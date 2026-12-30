import { app, dialog, safeStorage } from 'electron'
import { randomUUID, createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { MainProcessContext } from '../context'
import { exportProcessService } from '../../services/exportProcessService'
import { handleTrusted } from './trustedHandler'

type Binding = { origin: string; owner: string; token: string; cursors: Record<string, number> }

function storagePath() {
  if (!safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw Error('请先启用系统安全凭据存储')
  }
  return path.join(app.getPath('userData'), 'fnos-device.bin')
}

async function readBinding(): Promise<Binding | undefined> {
  try {
    return JSON.parse(safeStorage.decryptString(await fs.readFile(storagePath())))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

async function save(binding: Binding) {
  const file = storagePath()
  const temp = file + '.' + randomUUID()
  try {
    await fs.writeFile(temp, safeStorage.encryptString(JSON.stringify(binding)), { mode: 0o600, flag: 'wx' })
    await fs.rename(temp, file)
  } finally { await fs.rm(temp, { force: true }) }
}

type Receipt = { added: number; conflicts: number; duplicates: number }
function request(origin: string, action: 'pair', body: string): Promise<{ token: string }>
function request(origin: string, action: 'upload', body: string, token: string): Promise<Receipt>
async function request(origin: string, action: 'pair' | 'upload', body: string, token?: string): Promise<unknown> {
  const response = await fetch(origin + '/api/device/' + action, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: { 'X-CloudLight': '1', 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) }
  })
  if (!response.ok) throw Error(response.status === 403 ? '配对码、账号或授权无效，请重新配对' : '飞牛请求失败 HTTP ' + response.status)
  return response.json()
}

async function sendMedia(binding: Binding, root: string, relative: string) {
  if (!/^(images|videos|voices|files)\//.test(relative) || relative.includes(':')) throw Error('附件路径异常')
  const file = await fs.realpath(path.resolve(root, relative))
  if (!file.startsWith(await fs.realpath(root) + path.sep)) throw Error('附件路径越界')
  const stat = await fs.stat(file)
  if (!stat.isFile() || !stat.size || stat.size > 1024 ** 3) throw Error('单个附件须在 1 GiB 以内')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  const hash = digest.digest('hex')
  const stream = createReadStream(file)
  try {
    const options = {
      method: 'POST', redirect: 'error' as const, duplex: 'half' as const, signal: AbortSignal.timeout(90000),
      headers: { Authorization: 'Bearer ' + binding.token, 'X-CloudLight': '1',
        'Content-Length': String(stat.size), 'X-Content-SHA256': hash },
      body: stream
    }
    const result = await fetch(binding.origin + '/api/device/media', options)
    if (!result.ok || (await result.json() as {hash:string}).hash !== hash) throw Error('附件上传失败，请检查授权和反代上传限制')
    return { hash, name: path.basename(file) }
  } finally { stream.destroy() }
}

export function registerFnosHandlers(ctx: MainProcessContext) {
  let busy = false
  function ownerId() {
    const raw = String(ctx.getConfigService()?.get('myWxid') || '').trim()
    return /^wxid_/i.test(raw) ? raw.match(/^wxid_[a-z0-9]+/i)?.[0] || raw : raw.replace(/_[a-z0-9]{4}$/i, '')
  }
  handleTrusted('fnos:status', async () => {
    const owner = ownerId()
    const binding = await readBinding()
    return { owner, origin: binding?.owner === owner ? binding?.origin : undefined }
  })

  handleTrusted('fnos:sync', async (_, ids: string[], address: string, code: string, full: boolean, media = false) => {
    if (busy) throw Error('有同步任务正在进行')
    const owner = ownerId()
    if (!owner || !Array.isArray(ids) || !ids.length || ids.length > 200 ||
        ids.some(id => typeof id !== 'string' || !id || id.length > 512)) throw Error('请选择 1–200 个会话并检查当前账号')
    const url = new URL(address)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('请输入飞牛 HTTPS 根地址')
    const origin = url.origin
    busy = true
    try {
      let binding = await readBinding()
      if (code && !/^[0-9a-f]{32}$/.test(code)) throw Error('请检查配对码')
      if (!code && (!binding || binding.owner !== owner || binding.origin !== origin)) throw Error('请先在飞牛端生成配对码')
      const confirmation = await dialog.showMessageBox({
        type: 'question', buttons: ['取消', '确认上传'], defaultId: 0, cancelId: 0,
        message: '将所选聊天记录上传到 ' + origin + '？',
        detail: [owner, code ? '将替换本机配对，请在旧 NAS 上撤销旧授权。' : '',
          full || code ? '重新扫描全部历史' : '首次同步的会话会上传全部历史',
          ids.length + ' 个会话' + (media ? '（含图片、视频、语音和文件）' : '（仅文字及消息元数据）'), ...ids].filter(Boolean).join('\n')
      })
      if (confirmation.response !== 1) return '已取消'
      if (code) {
        const { token } = await request(origin, 'pair', JSON.stringify({ owner, code }))
        if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw Error('配对响应无效')
        binding = { origin, owner, token, cursors: {} }
        await save(binding)
      }
      if (!binding) throw Error('未配对')
      const directory = await fs.mkdtemp(path.join(app.getPath('temp'), 'cloudlight-nas-'))
      let files = 0
      const end = Math.floor(Date.now() / 1000)
      let added = 0, conflicts = 0, completed = 0
      try {
        for (const id of new Set(ids)) {
          const key = (media ? 'media:' : 'session:') + id
          const start = full ? 0 : Math.max(0, (binding.cursors[key] || 0) - 86400)
          const ranges = [{ start, end }]
          let uploaded = false
          while (ranges.length) {
            const range = ranges.pop()!
            const folder = await fs.mkdtemp(path.join(directory, 'batch-'))
            const file = path.join(folder, 'session.json')
            if (ownerId() !== owner) throw Error('已切换账号，请重试')
            const result = await exportProcessService.exportSession(randomUUID(), id, file,
              { format: 'chatlab', dateRange: range, fnosMedia: media })
            if (!result.success) {
              if (result.error === '没有消息可导出') continue
              throw Error(result.error || '导出失败')
            }
            const fits = (await fs.stat(file)).size <= (media ? 7 : 16) * 1024 ** 2
            const data = fits ? await fs.readFile(file, 'utf8') : ''
            await fs.unlink(file)
            const batch = fits ? JSON.parse(data) : undefined
            if (!fits || batch.messages.length > 50000) {
              await fs.rm(folder, { recursive: true, force: true })
              if (range.start >= range.end) throw Error('单秒内的记录超过上传限制，请检查此会话')
              // Split only between seconds so equal-time fallback identities stay together.
              const middle = Math.floor((range.start + range.end) / 2)
              ranges.push({ start: middle + 1, end: range.end }, { start: range.start, end: middle })
              continue
            }
            if (batch.meta.ownerId !== owner || batch.meta.sessionId !== id) throw Error('账号或会话不符，已停止上传')
            if (media) for (const message of batch.messages) {
              if (!message.fnosFile) continue
              message.attachment = await sendMedia(binding, folder, message.fnosFile)
              delete message.fnosFile
              files++
            }
            const ack = await request(origin, 'upload', media ? JSON.stringify(batch) : data, binding.token)
            await fs.rm(folder, { recursive: true, force: true })
            if (![ack.added, ack.conflicts, ack.duplicates].every(n => Number.isSafeInteger(n) && n >= 0) ||
                ack.added + ack.conflicts + ack.duplicates !== batch.messages.length) throw Error('飞牛未确认完整批次，请重试')
            added += ack.added
            conflicts += ack.conflicts
            uploaded = true
          }
          if (!uploaded) continue
          binding.cursors[key] = end
          await save(binding)
          completed++
        }
        return '已同步 ' + completed + ' 个会话，新增 ' + added + ' 条，冲突保留原文 ' + conflicts + ' 条，上传附件 ' + files + ' 个'
      } finally {
        await fs.rm(directory, { recursive: true, force: true })
      }
    } finally { busy = false }
  })
}
