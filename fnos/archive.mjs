import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export class InvalidArchive extends Error {}
function check(ok, message = '请使用桌面版导出的微信 ChatLab JSON 或 JSONL') {
  if (!ok) throw new InvalidArchive(message)
}
function field(s) {
  return typeof s === 'string' && s.trim() && s.length <= 512 && !s.includes('\0')
}
function decode(text) {
  text = text.replace(/^\uFEFF/, '').trim()
  try { return JSON.parse(text) } catch {
    const lines = text.split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s))
    const header = lines.shift()
    check(header?._type === 'header' && lines.every(x => ['member','message'].includes(x?._type)))
    return { ...header, messages: lines.filter(x => x._type === 'message') }
  }
}
export function archive(file) {
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS admin(id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT, hash TEXT);
    CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY, owner TEXT, peer TEXT, name TEXT, UNIQUE(owner,peer));
    CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, chat INTEGER REFERENCES chats(id),
      identity TEXT, time INTEGER, sender TEXT, nickname TEXT, body TEXT, original TEXT, UNIQUE(chat,identity));
    CREATE TABLE IF NOT EXISTS objects(owner TEXT,hash TEXT,PRIMARY KEY(owner,hash));
    CREATE TABLE IF NOT EXISTS attachments(message INTEGER PRIMARY KEY REFERENCES messages(id),hash TEXT,name TEXT);
    CREATE INDEX IF NOT EXISTS timeline ON messages(chat,time DESC,id DESC);`)
  const owned=db.prepare('SELECT 1 FROM objects WHERE owner=? AND hash=?')
  const attach=db.prepare('INSERT OR IGNORE INTO attachments VALUES(?,?,?)')
  const insert = db.prepare(`INSERT INTO messages(chat,identity,time,sender,nickname,body,original)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(chat,identity) DO NOTHING`)
  const existing = db.prepare('SELECT id,time,sender,body FROM messages WHERE chat=? AND identity=?')
  function ingest(text, allowedOwner) {
    const {chatlab,meta,messages} = decode(text) ?? {}
    if (allowedOwner !== undefined) check(meta?.ownerId===allowedOwner, '设备未获此账号授权')
    check(chatlab?.version && meta?.platform === 'wechat' && Array.isArray(messages) && messages.length)
    const peer = meta.sessionId || meta.groupId
    check(field(meta.ownerId) && field(peer), '缺少账号或会话 ID，请使用新版桌面端重新导出')
    check(field(meta.name) && messages.length <= 50000, '请检查会话名称，单文件最多 5 万条消息')
    const counts = new Map()
    let added = 0, conflicts = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      const {id} = db.prepare(`INSERT INTO chats(owner,peer,name) VALUES(?,?,?)
        ON CONFLICT(owner,peer) DO UPDATE SET name=excluded.name RETURNING id`).get(meta.ownerId,peer,meta.name)
      for (const m of messages) {
        check(field(m?.sender) && Number.isSafeInteger(m.timestamp) && m.timestamp >= 0 && m.timestamp < 1e11 &&
          Number.isInteger(m.type) && (m.content === null || typeof m.content === 'string') &&
          (m.platformMessageId == null || field(m.platformMessageId)), '消息字段不完整或格式有误，已取消该文件导入')
        let identity = 'server:' + m.platformMessageId
        if (!m.platformMessageId || m.platformMessageId === '0') {
          const key = createHash('sha256').update(JSON.stringify([m.sender,m.timestamp,m.type,m.content])).digest('hex')
          const index = counts.get(key) ?? 0
          counts.set(key,index+1)
          identity = `${key}:${index}`
        }
        const nickname = [m.groupNickname,m.accountName,m.sender].find(field)
        const body = m.content ?? `[消息类型 ${m.type}]`
        const result = insert.run(id,identity,m.timestamp,m.sender,nickname,body,JSON.stringify(m))
        let messageId=result.lastInsertRowid
        if (result.changes) added++
        else {
          const old = existing.get(id,identity)
          if (old.time !== m.timestamp || old.sender !== m.sender || old.body !== body) { conflicts++; continue }
          messageId=old.id
        }
        if (allowedOwner && m.attachment) {
          const {hash,name}=m.attachment
          check(field(name) && !/[\\/\x00-\x1f]/.test(name) && typeof hash==='string' && owned.get(allowedOwner,hash),'无效附件')
          attach.run(messageId,hash,name)
        }
      }
      db.exec('COMMIT')
      return {id,added,duplicates:messages.length-added-conflicts,conflicts}
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  return {db,ingest,
    chats: db.prepare(`SELECT c.*,count(*) total,max(time) latest FROM chats c JOIN messages m ON c.id=m.chat
      GROUP BY c.id ORDER BY latest DESC,c.id`),
    page: db.prepare(`SELECT id,time,nickname,sender,body,(SELECT name FROM attachments WHERE message=messages.id) attachment
      FROM messages WHERE chat=? AND (time,id)<(?,?)
      AND (?='' OR instr(lower(body),lower(?)) OR instr(lower(nickname),lower(?))) ORDER BY time DESC,id DESC LIMIT 51`)
  }
}
