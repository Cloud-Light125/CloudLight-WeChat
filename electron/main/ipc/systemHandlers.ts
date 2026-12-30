import { handleTrusted } from './trustedHandler'
import { localPath, externalUrl, within, mediaExtension } from '../localAccess'
import type { WebContents } from 'electron'
import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'
import { getUserDataPath } from '../../services/runtimePaths'

const HOME_BACKGROUND_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif'])
const HOME_BACKGROUND_VIDEO_EXTS = new Set(['.mp4', '.webm', '.ogg'])
const MAX_HOME_BACKGROUND_BYTES = 100 * 1000 * 1000

function resolveHomeBackgroundMediaType(ext: string): 'image' | 'video' | null {
  if (HOME_BACKGROUND_IMAGE_EXTS.has(ext)) return 'image'
  if (HOME_BACKGROUND_VIDEO_EXTS.has(ext)) return 'video'
  return null
}

function clearPreviousHomeBackgrounds(dir: string, keepPath: string): void {
  if (!fs.existsSync(dir)) return
  const resolvedKeepPath = path.resolve(keepPath)
  for (const name of fs.readdirSync(dir)) {
    const itemPath = path.join(dir, name)
    if (name.startsWith('custom-background.') && path.resolve(itemPath) !== resolvedKeepPath) {
      fs.rmSync(itemPath, { force: true })
    }
  }
}

const grants = new WeakMap<WebContents, Map<string, boolean>>()

function grant(sender: WebContents, file: string, save = false) {
  if (!grants.has(sender)) {
    sender.once('did-navigate', () => grants.delete(sender))
  }
  const files = grants.get(sender) ?? new Map<string, boolean>()
  files.set(localPath(file, save), save)
  grants.set(sender, files)
}

function authorized(sender: WebContents, file: string, write = false) {
  const resolved = localPath(file, write)
  const permission = grants.get(sender)?.get(resolved)
  if (permission === true || (!write && permission === false)) {
    if (write) grants.get(sender)?.delete(resolved)
    return resolved
  }
  if (!write && within(resolved, localPath(getUserDataPath())) && mediaExtension.test(path.extname(resolved))) return resolved
  throw new Error('请先在文件对话框选择该路径')
}

export function registerSystemHandlers(): void {
  handleTrusted('dialog:openFile', async ({ sender }, options) => {
    const { dialog } = await import('electron')
    const result = await dialog.showOpenDialog(options)
    for (const file of result.filePaths) grant(sender, file)
    return result
  })

  handleTrusted('dialog:saveFile', async ({ sender }, options) => {
    const { dialog } = await import('electron')
    const result = await dialog.showSaveDialog(options)
    if (!result.canceled && result.filePath) grant(sender, result.filePath, true)
    return result
  })

  handleTrusted('file:delete', async ({ sender }, filePath: string) => {
    try {
      const fs = await import('fs')
      filePath = authorized(sender, filePath, true)
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
        return { success: true }
      }
      return { success: false, error: '文件不存在' }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  })

  handleTrusted('file:copy', async ({ sender }, sourcePath: string, destPath: string) => {
    try {
      const fs = await import('fs')
      sourcePath = authorized(sender, sourcePath)
      destPath = authorized(sender, destPath, true)
      if (!fs.existsSync(sourcePath)) {
        return { success: false, error: '源文件不存在' }
      }
      fs.copyFileSync(sourcePath, destPath)
      return { success: true }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  })

  handleTrusted('file:importHomeBackground', async ({ sender }, sourcePath: string) => {
    try {
      const source = authorized(sender, sourcePath)
      if (!source) {
        return { success: false, error: '未选择文件' }
      }
      if (!fs.existsSync(source)) {
        return { success: false, error: '文件不存在' }
      }
      const sourceStat = fs.statSync(source)
      if (sourceStat.size > MAX_HOME_BACKGROUND_BYTES) {
        return { success: false, error: '背景文件不能超过 100MB' }
      }

      const ext = path.extname(source).toLowerCase()
      const mediaType = resolveHomeBackgroundMediaType(ext)
      if (!mediaType) {
        return { success: false, error: '仅支持 JPG、PNG、WebP、GIF、MP4、WebM、OGG 文件' }
      }

      const targetDir = path.join(getUserDataPath(), 'home-background')
      fs.mkdirSync(targetDir, { recursive: true })
      const targetPath = path.join(targetDir, `custom-background${ext}`)

      if (path.resolve(source) !== path.resolve(targetPath)) {
        fs.copyFileSync(source, targetPath)
      }
      clearPreviousHomeBackgrounds(targetDir, targetPath)

      return {
        success: true,
        path: targetPath,
        url: `${pathToFileURL(targetPath).toString()}?v=${Date.now()}`,
        mediaType
      }
    } catch (error: any) {
      return { success: false, error: error.message || String(error) }
    }
  })

  handleTrusted('file:writeBase64', async ({ sender }, filePath: string, base64Data: string) => {
    try {
      const fs = await import('fs')
      fs.writeFileSync(authorized(sender, filePath, true), Buffer.from(base64Data, 'base64'))
      return { success: true }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  })

  handleTrusted('shell:openPath', async ({ sender }, path: string) => {
    const { shell } = await import('electron')
    const target = localPath(path)
    if (!within(target, localPath(getUserDataPath())) && !grants.get(sender)?.has(target)) {
      const { dialog } = await import('electron')
      const answer = await dialog.showMessageBox({ message: '打开本地文件或目录？', detail: target, buttons: ['取消', '打开'], defaultId: 0, cancelId: 0 })
      if (answer.response !== 1) return '已取消'
    }
    if (!fs.statSync(target).isDirectory() && !/\.(pdf|txt|csv|docx|xlsx|png|jpe?g|gif|mp4|webp|mp3|wav)$/i.test(target)) {
      return '请在文件管理器中打开此类型的文件'
    }
    return shell.openPath(target)
  })

  handleTrusted('shell:openExternal', async ({ sender }, url: string) => {
    const { shell } = await import('electron')
    return shell.openExternal(externalUrl(url))
  })

  handleTrusted('shell:showItemInFolder', async ({ sender }, fullPath: string) => {
    const { shell } = await import('electron')
    const targetPath = localPath(fullPath)
    if (!targetPath) {
      throw new Error('路径为空')
    }
    if (!fs.existsSync(targetPath)) {
      throw new Error(`文件不存在: ${targetPath}`)
    }
    return shell.showItemInFolder(targetPath)
  })
}
