import { ipcMain } from 'electron'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function normalizeFilePath(filePath: string): string {
  const normalized = resolve(filePath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export const handleTrusted: typeof ipcMain.handle = (channel, listener) => {
  ipcMain.handle(channel, (event, ...args) => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) throw new Error('仅允许应用顶层页面访问')
    const url = new URL(frame.url)
    const dev = process.env.VITE_DEV_SERVER_URL
    if (dev) {
      if (url.origin !== new URL(dev).origin) throw new Error('页面来源未授权')
    } else {
      const expected = normalizeFilePath(join(__dirname, '../dist/index.html'))
      if (url.protocol !== 'file:' || normalizeFilePath(fileURLToPath(url)) !== expected) {
        throw new Error('页面来源未授权')
      }
    }
    return listener(event, ...args)
  })
}
