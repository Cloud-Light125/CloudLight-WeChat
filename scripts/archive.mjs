import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { backup, restore, files } from './archive-store.mjs'

function readChat(file) {
  const raw = fs.readFileSync(file, 'utf8')
  if (!file.endsWith('.jsonl')) return JSON.parse(raw)
  const [header, ...items] = raw.trim().split(/\r?\n/).map(line => JSON.parse(line))
  return { ...header, members: items.filter(m => m._type === 'member'), messages: items.filter(m => m._type === 'message') }
}

export function merge(inputs) {
  if (!inputs.length) throw Error('请选择同一账号、同一会话的 ChatLab 文件')
  const members = new Map(), messages = new Map()
  let output, scope
  for (const file of inputs) {
    const chat = readChat(file)
    const { ownerId, sessionId, groupId } = chat.meta
    if (!ownerId || !(sessionId || groupId) || !chat.chatlab) throw Error('缺少 ChatLab 账号或会话 ID，请重新导出')
    const key = JSON.stringify([ownerId, sessionId || groupId])
    if (scope && scope !== key) throw Error('拒绝跨账号或跨会话合并')
    scope = key
    output ??= { chatlab: chat.chatlab, meta: chat.meta }
    for (const member of chat.members) members.set(member.platformId, member)
    const occurrences = new Map()
    for (const m of chat.messages) {
      if (!Number.isFinite(m.timestamp) || !m.sender) throw Error('消息缺少时间或发送方')
      const id = m.platformMessageId
      if (typeof id === 'number' && !Number.isSafeInteger(id)) throw Error('消息 ID 精度不足')
      const hasId = id && String(id) !== '0'
      const base = JSON.stringify(hasId ? [String(id), m.timestamp] : [null, m.sender, m.timestamp, m.type, m.content])
      const n = hasId ? 1 : (occurrences.get(base) ?? 0) + 1
      occurrences.set(base, n)
      const index = base + ':' + n
      const old = messages.get(index)
      if (old && (old.sender !== m.sender || old.content !== m.content || old.type !== m.type)) {
        throw Error('相同消息 ID 与时间出现内容冲突，已停止合并')
      }
      messages.set(index, { ...old, ...m })
    }
  }
  return { ...output, members: [...members.values()], messages: [...messages.values()].sort((a,b) => a.timestamp - b.timestamp) }
}

// Each catalog is a disposable local index. Its source files remain authoritative.
export function catalog(output, inputs) {
  if (!inputs.length) throw Error('请选择 ChatLab 文件')
  fs.closeSync(fs.openSync(output, 'wx', 0o600))
  const db = new DatabaseSync(output)
  try {
    db.exec('BEGIN; CREATE TABLE messages(owner TEXT, session TEXT, timestamp INTEGER, sender TEXT, type INTEGER, content TEXT, serverId TEXT, source TEXT); CREATE INDEX timeline ON messages(owner, session, timestamp)')
    const groups = new Map()
    for (const file of inputs) {
      const { ownerId, sessionId, groupId } = readChat(file).meta
      const scope = JSON.stringify([ownerId, sessionId || groupId])
      if (!groups.has(scope)) groups.set(scope, [])
      groups.get(scope).push(file)
    }
    const insert = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)')
    for (const group of groups.values()) {
      const { meta, messages } = merge(group)
      const source = JSON.stringify(group.map(f => path.basename(f)))
      for (const m of messages) insert.run(meta.ownerId, meta.sessionId || meta.groupId, m.timestamp, m.sender,
        m.type, m.content ?? '', String(m.platformMessageId ?? ''), source)
    }
    db.exec('COMMIT')
    return db.prepare('SELECT count(*) AS total FROM messages').get().total
  } finally { db.close() }
}

export function indexMedia(root, output) {
  const fd = fs.openSync(output, 'wx', 0o600)
  let count = 0
  try {
    for (const file of files(root)) {
      const source = path.resolve(root, file)
      const image = /\.(jpg|jpeg|gif|webp|png|bmp)$/i.test(file)
      const voice = /\.(wav|mp3|m4a|ogg|flac)$/i.test(file)
      if (!image && !voice) continue
      let text
      const options = { timeout: 120000, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 ** 2 }
      if (fs.existsSync(source + '.txt')) {
        if (!fs.lstatSync(source + '.txt').isFile()) throw Error('无效转写文件')
        text = fs.readFileSync(source + '.txt', 'utf8')
      } else if (image) {
        text = execFileSync('tesseract', [source, 'stdout', '-l', 'chi_sim+eng'], options)
      } else {
        const model = process.env.CLOUDLIGHT_WHISPER_MODEL
        if (!model) throw Error('请指定 CLOUDLIGHT_WHISPER_MODEL')
        text = execFileSync('whisper-cli', ['-m', model, '-l', 'auto', '-nt', '-f', source], options)
      }
      fs.writeFileSync(fd, JSON.stringify({ file, kind: image ? 'ocr' : 'voice', text: text.trim() }) + '\n')
      count++
    }
  } finally { fs.closeSync(fd) }
  return count
}

export function* search(file, query) {
  if (!query?.trim()) throw Error('请指定关键词')
  if (file.endsWith('.sqlite')) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      yield* db.prepare('SELECT * FROM messages WHERE instr(lower(content),lower(?)) > 0 ORDER BY timestamp').iterate(query)
    } finally { db.close() }
    return
  }
  const items = file.endsWith('.jsonl')
    ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    : readChat(file).messages
  for (const item of items) {
    if (String(item.text ?? item.content ?? '').toLowerCase().includes(query.toLowerCase())) yield item
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, first, ...args] = process.argv.slice(2)
  if (action === 'merge') fs.writeFileSync(first, JSON.stringify(merge(args)), { flag: 'wx', mode: 0o600 })
  else if (action === 'catalog') console.log(catalog(first, args))
  else if (action === 'backup') console.log(backup(first, args[0]))
  else if (action === 'restore') console.log(restore(first, args[0], args[1]))
  else if (action === 'upload' || action === 'download') {
    const remote = args[0]
    if (!/^[a-zA-Z0-9_-]{2,}:[^:]*$/.test(remote)) throw Error('请使用已配置的 rclone 远端')
    const local = path.resolve(first)
    const env = { ...process.env }
    delete env.CLOUDLIGHT_BACKUP_PASSWORD
    if (action === 'upload') {
      const salt = fs.readFileSync(path.join(local, 'salt'))
      const names = execFileSync('rclone', ['lsf', remote, '--max-depth', '1', '--include', '/salt'], { env, encoding: 'utf8', windowsHide: true })
      if (names.trim() && !execFileSync('rclone', ['cat', remote.replace(/\/$/, '') + '/salt'], { env, windowsHide: true }).equals(salt)) {
        throw Error('远端属于另一备份库')
      }
    } else {
      fs.mkdirSync(local, { mode: 0o700 })
    }
    const copy = (kind) => execFileSync('rclone', ['copy', ...(action === 'upload' ? [local, remote] : [remote, local]),
      '--include', '/' + kind, '--immutable', '--checkers', '2', '--transfers', '2'], { env, stdio: 'inherit', windowsHide: true })
    copy('salt')
    copy('data-*')
    copy('snapshot-*')
  }
  else if (action === 'index') console.log(indexMedia(first, args[0]))
  else if (action === 'search') {
    for (const file of args) for (const hit of search(file, first)) console.log(JSON.stringify(hit))
  } else throw Error('请指定 merge / catalog / backup / upload / download / restore / index / search，参见 docs/archive.md')
}
