function bufferToHex(buffer: Buffer): string {
  return Array.from(buffer)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function sqlLiteral(value: any): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'object' && value && typeof value.type === 'string' && 'value' in value) {
    return sqlLiteral(value.value)
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (Buffer.isBuffer(value)) return `X'${bufferToHex(value)}'`
  if (value instanceof Uint8Array) return `X'${bufferToHex(Buffer.from(value))}'`
  return `'${String(value).replace(/'/g, "''")}'`
}

// Preserve SQLite quoted tokens and comments, including doubled delimiters.
const tokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|[?]/g

export function inlineParams(sql: string, params: unknown[]): string {
  let index = 0
  const result = sql.replace(tokens, part => {
    if (part !== '?') return part
    if (index === params.length) throw new Error('缺少 SQL 参数')
    return sqlLiteral(params[index++])
  })
  if (index !== params.length) throw new Error('SQL 参数过多')
  return result
}

export function boundedQuery(sql: string, limit: number): string {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('行数超限')
  const source = sql.trim().replace(/;$/, '')
  const code = source.replace(tokens, part => part === '?' ? '?' : ' ').trim()
  if (source.includes('\0') || /;|\/\*|['"\[]/.test(code)) throw new Error('只允许单条完整查询')
  if (/^pragma\s+(table_info|table_xinfo|table_list)\b/i.test(code)) {
    const match = /^pragma\s+(table_info|table_xinfo|table_list)(\s*\(\s*(?:"[^"]+"|'[^']+'|\w+)\s*\))?$/i.exec(source)
    if (!match) throw new Error('表信息参数无效')
    const arg = match[2]?.trim().slice(1, -1).trim()
    const table = arg && /^['"]/.test(arg) ? arg.slice(1, -1) : arg
    const args = table ? '(' + sqlLiteral(table) + ')' : ''
    return 'SELECT * FROM pragma_' + match[1] + args + ' LIMIT ' + (limit + 1)
  }
  if (!/^(select|with|explain)\b/i.test(code) ||
      /\b(insert|update|delete|drop|alter|create|attach|detach|vacuum|reindex|begin|commit|rollback|pragma|load_extension|writefile|readfile)\b/i.test(code)) {
    throw new Error('只允许只读查询')
  }
  if (/^explain\b/i.test(code)) throw new Error('请使用 SELECT 或 WITH 查询')
  return 'SELECT * FROM (\n' + source + '\n) LIMIT ' + (limit + 1)
}
