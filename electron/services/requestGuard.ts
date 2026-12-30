import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export function sameToken(expected: string, input: string) {
  if (!expected || !input) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(input)
  return a.length === b.length && timingSafeEqual(a, b)
}

export class BodyTooLarge extends Error {}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let remaining = 4 * 1024 * 1024
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk)
    remaining -= bytes.length
    if (remaining < 0) {
      req.resume()
      throw new BodyTooLarge('请求体超过 4 MiB')
    }
    chunks.push(bytes)
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim() || '{}')
  return parsed && typeof parsed === 'object' ? parsed : {}
}
