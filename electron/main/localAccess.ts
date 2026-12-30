import fs from 'node:fs'
import path from 'node:path'

export function localPath(input: string, creating = false): string {
  if (!path.isAbsolute(input) || /^[\\/]{2}/.test(input) || input.slice(path.parse(input).root.length).includes(':')) {
    throw new Error('需要本地绝对路径')
  }
  if (creating && !fs.existsSync(input)) {
    // lstat also detects a dangling link.
    try {
      fs.lstatSync(input)
      throw new Error('无效目标')
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err
    }
    return path.join(localPath(path.dirname(input)), path.basename(input))
  }
  const real = fs.realpathSync(input)
  if (/^[\\/]{2}/.test(real)) throw new Error('禁止网络路径')
  return real
}

export function within(file: string, root: string): boolean {
  const relative = path.relative(root, file)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

export const mediaExtension = /^\.(png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov|ogg|mp3|wav|m4a)$/i

export function externalUrl(input: string) {
  const url = new URL(input)
  if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) throw new Error('不支持此链接类型')
  return url.href
}
