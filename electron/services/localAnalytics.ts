import { dbAdapter } from './dbAdapter'
import { findMessageDbPaths } from './dbStoragePaths'
import { extractExactMessageTableHash, getMessageTableColumns, getMessageTableHash, getMyRowId, hasName2IdTable } from './messageDbScanner'
import { resolveContactNames } from './contactNameResolver'
import { cleanAccountDirName } from './chat/accountUtils'
import { decodeMessageContent } from './chat/rowDecoders'
import { SYSTEM_USERNAME_CONTAINS, SYSTEM_USERNAME_EXACT, SYSTEM_USERNAME_PREFIXES } from './statsConstants'
import { buildMessageStatsWhere, quoteIdent } from './statsSqlHelpers'
import { createReport, type ReportRow } from './messageReport'
import type { ReportContact, ReportFilter, MessageReport } from '../../src/types/messageReport'

type Shard = { path: string; table: string; hash: string }

async function catalog(account: string) {
  const paths = findMessageDbPaths()
  if (!paths.length) throw new Error('未找到本地消息库，请检查当前账号的数据目录')
  const shards: Shard[] = []
  const users = new Set<string>()
  // 旧库可能只有会话列表，新库的 Name2Id 还能找回已从列表移除的会话。
  const tables = await dbAdapter.all<{ name: string }>('session', '', "SELECT name FROM sqlite_master WHERE type='table'").catch(() => [])
  const session = tables.find(t => /^(sessiontable|session)$/i.test(t.name))
  if (session) {
    const cols = await dbAdapter.all<{ name: string }>('session', '', `PRAGMA table_info(${quoteIdent(session.name)})`)
    const col = cols.find(c => /^user_?name$/i.test(c.name))
    if (col) {
      const rows = await dbAdapter.all<{ id: string }>('session', '', `SELECT ${quoteIdent(col.name)} AS id FROM ${quoteIdent(session.name)}`)
      for (const row of rows) if (row.id) users.add(row.id)
    }
  }
  for (const path of paths) {
    const names = await dbAdapter.all<{ name: string }>('message', path, "SELECT name FROM sqlite_master WHERE type='table'")
    for (const { name } of names) {
      const hash = extractExactMessageTableHash(name)
      if (hash) shards.push({ path, table: name, hash })
    }
    if (await hasName2IdTable(path)) {
      const rows = await dbAdapter.all<{ user_name: string }>('message', path, 'SELECT user_name FROM Name2Id')
      for (const row of rows) if (row.user_name) users.add(row.user_name)
    }
  }
  const hashes = new Set(shards.map(s => s.hash))
  const ids = new Map<string, string>()
  for (const id of users) {
    const key = id.toLowerCase()
    if (id === account || id === cleanAccountDirName(account) || SYSTEM_USERNAME_EXACT.has(key)
      || SYSTEM_USERNAME_PREFIXES.some(p => key.startsWith(p)) || SYSTEM_USERNAME_CONTAINS.some(p => key.includes(p))) continue
    const hash = getMessageTableHash(id)
    if (hashes.has(hash)) ids.set(hash, id)
  }
  if (shards.length && !users.size) throw new Error('无法识别消息库中的会话')
  return { ids, shards }
}

export async function reportContacts(account: string): Promise<ReportContact[]> {
  const { ids } = await catalog(account)
  const names = await resolveContactNames([...ids.values()])
  return Array.from(ids.values(), id => ({ id, name: names.get(id)?.displayName || id, group: id.endsWith('@chatroom') }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
}

export async function analyzeLocal(account: string, filter: ReportFilter, progress: (percent: number) => void): Promise<MessageReport> {
  const { start, end, session, scope } = filter
  for (const value of [start, end]) {
    if (value !== undefined && !Number.isSafeInteger(value)) throw new Error('日期无效')
  }
  if (start !== undefined && end !== undefined && start >= end) throw new Error('结束日期不能早于开始日期')
  const { ids, shards } = await catalog(account)
  const excluded = new Set(filter.excluded)
  const selected = shards.filter(s => {
    const id = ids.get(s.hash)
    if (!id || excluded.has(id)) return false
    if (session) return id === session
    return scope === 'all' || (scope === 'group') === id.endsWith('@chatroom')
  })
  const group = session.endsWith('@chatroom')
  const dual = !!session && !group
  const report = createReport(dual)
  const where = buildMessageStatsWhere({ alias: 'm', range: { startTimeSec: start, endTimeSec: end } })
  const self = [account, cleanAccountDirName(account)]
  for (const [index, { path, table, hash }] of selected.entries()) {
    const cols = await getMessageTableColumns(path, table)
    const mapped = cols.hasRealSenderId && await hasName2IdTable(path)
    const me = mapped ? await getMyRowId(path, self) : null
    const fields = ['m.rowid AS seq', 'm.create_time AS stamp', 'm.local_type AS kind']
    const args: unknown[] = []
    if (me != null) {
      fields.push('CASE WHEN m.real_sender_id > 0 THEN m.real_sender_id = ? END AS direction')
      args.push(me)
    } else {
      fields.push(cols.hasIsSend ? 'm.is_send AS direction' : 'NULL AS direction')
    }
    if (group && mapped) fields.push('n.user_name AS member')
    if (dual) {
      for (const [col, alias] of [[cols.contentColumn, 'body'], ['compress_content', 'compressed']]) {
        if (col && cols.names.has(col)) fields.push(`CASE WHEN m.local_type = 1 THEN m.${quoteIdent(col)} END AS ${alias}`)
      }
    }
    const join = group && mapped ? 'LEFT JOIN Name2Id n ON m.real_sender_id = n.rowid' : ''
    // 使用 rowid 游标，避免大表 OFFSET 反复扫描。全局统计不读取正文。
    let cursor = 0
    const page = dual ? 512 : 4096
    for (;;) {
      progress(Math.floor(index * 100 / selected.length))
      const rows = await dbAdapter.all<ReportRow & { body?: unknown; compressed?: unknown }>('message', path,
        `SELECT ${fields.join(',')} FROM ${quoteIdent(table)} m ${join}
         ${where.sql} AND m.rowid > ? ORDER BY m.rowid LIMIT ${page}`, [...args, ...where.params, cursor])
      if (!rows.length) break
      for (const row of rows) {
        if (dual && Number(row.kind) === 1) row.phrase = decodeMessageContent(row.body, row.compressed)
        report.add(ids.get(hash)!, row)
      }
      const next = Number(rows[rows.length - 1].seq)
      if (!(next > cursor)) throw new Error('消息分页失败')
      cursor = next
      if (rows.length < page) break
    }
  }
  const result = report.finish()
  const names = await resolveContactNames(result.members.map(m => m.id))
  const memberNames = Object.fromEntries([...names].map(([id, item]) => [id, self.includes(id) ? '我' : item.displayName]))
  progress(100)
  return { ...result, memberNames }
}
