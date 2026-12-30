import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto'

function inside(root, target) {
  const rel = path.relative(root, target)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

export function* files(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(prefix, entry.name)
    if (entry.isSymbolicLink()) throw Error('归档目录不能含链接')
    if (entry.isDirectory()) yield* files(path.join(dir, entry.name), name)
    else if (entry.isFile()) yield name.split(path.sep).join('/')
  }
}

const block = 4 * 1024 * 1024
function store(root, create) {
  const password = process.env.CLOUDLIGHT_BACKUP_PASSWORD
  if (!password || password.length < 12) throw Error('请设置至少 12 位的 CLOUDLIGHT_BACKUP_PASSWORD')
  const saltPath = path.join(root, 'salt')
  if (create && !fs.existsSync(saltPath)) fs.writeFileSync(saltPath, randomBytes(32), { flag: 'wx' })
  const keys = scryptSync(password, fs.readFileSync(saltPath), 64, { N: 65536, maxmem: 128 * 1024 ** 2 })
  const key = keys.subarray(0, 32)
  const idOf = (kind, bytes) => createHmac('sha256', keys.subarray(32)).update(kind).update(bytes).digest('hex')
  function get(kind, id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('无效对象编号')
    const file = path.join(root, kind + '-' + id)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > (kind === 'data' ? block : 128 * 1024 ** 2) + 28) throw Error('无效对象')
    const raw = fs.readFileSync(file)
    const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    cipher.setAAD(Buffer.from(kind + id))
    cipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()])
  }
  function put(kind, bytes) {
    const id = idOf(kind, bytes)
    const file = path.join(root, kind + '-' + id)
    if (fs.existsSync(file)) {
      get(kind, id)
      return id
    }
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(kind + id))
    const body = Buffer.concat([cipher.update(bytes), cipher.final()])
    const temp = file + '.' + randomBytes(8).toString('hex')
    fs.writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), body]), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
    return id
  }
  return { put, get }
}

export function backup(source, target) {
  source = fs.realpathSync(source)
  fs.mkdirSync(target, { recursive: true })
  target = fs.realpathSync(target)
  if (inside(source, target) || inside(target, source)) throw Error('备份目录与源目录必须分离')
  const { put } = store(target, true)
  const manifest = []
  const buffer = Buffer.alloc(block)
  for (const name of files(source)) {
    const fd = fs.openSync(path.join(source, name), 'r')
    try {
      const initial = fs.fstatSync(fd)
      const ids = []
      let n
      while ((n = fs.readSync(fd, buffer, 0, block, null))) ids.push(put('data', buffer.subarray(0, n)))
      const end = fs.fstatSync(fd)
      if (initial.size !== end.size || initial.mtimeMs !== end.mtimeMs) throw Error('备份期间文件发生变化')
      manifest.push({ name, ids })
    } finally { fs.closeSync(fd) }
  }
  const bytes = Buffer.from(JSON.stringify(manifest))
  if (bytes.length > 128 * 1024 ** 2) throw Error('快照清单过大，请分目录备份')
  return put('snapshot', bytes)
}

export function restore(root, id, dest) {
  const { get } = store(root, false)
  const manifest = JSON.parse(get('snapshot', id).toString('utf8'))
  fs.mkdirSync(dest, { mode: 0o700 })
  for (const { name, ids } of manifest) {
    if (name.split('/').some(p => !p || /[:\\]|[. ]$/.test(p))) throw Error('无效文件路径')
    const file = path.resolve(dest, name)
    if (!inside(dest, file)) throw Error('路径越界')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      for (const chunk of ids) fs.writeFileSync(fd, get('data', chunk))
    } finally { fs.closeSync(fd) }
  }
  return manifest.length
}
