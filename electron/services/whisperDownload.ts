import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs'
import { appendFile, rm } from 'node:fs/promises'
import { get } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { HttpsProxyAgent } from 'https-proxy-agent'

export interface WhisperAsset {
    url: string
    size: number
    sha256: string
}

async function request(url: URL, offset: number, signal: AbortSignal, end?: number, redirects = 5): Promise<{ res: IncomingMessage; url: URL }> {
    signal.throwIfAborted()
    if (url.protocol !== 'https:' || url.username || url.password) throw Error('下载地址无效')
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = get(url, {
            signal,
            agent: proxy ? new HttpsProxyAgent(proxy) : undefined,
            headers: { 'User-Agent': 'CloudLight-WeChat/1.0', 'Accept-Encoding': 'identity',
                ...(offset || end !== undefined ? { Range: 'bytes=' + offset + '-' + (end ?? '') } : {}) }
        }, resolve)
        req.once('error', reject)
        req.setTimeout(45000, () => req.destroy(Error('下载超时')))
    })
    if ([301, 302, 303, 307, 308].includes(response.statusCode || 0)) {
        response.destroy()
        if (!redirects || !response.headers.location) throw Error('下载重定向失败')
        return request(new URL(response.headers.location, url), offset, signal, end, redirects - 1)
    }
    return { res: response, url }
}

// Only commit contiguous, validated ranges. At most six parts are in flight or buffered.
async function downloadRanges(asset: WhisperAsset, partial: string, offset: number, signal: AbortSignal,
    progress: (bytes: number, total: number) => void) {
    const stop = new AbortController()
    const chunk = 2 * 1024 * 1024
    let source = new URL(asset.url)
    async function part(start: number) {
        const end = Math.min(asset.size, start + chunk) - 1
        const buf = Buffer.alloc(end - start + 1)
        let pos = 0
        let span = chunk
        let failures = 0
        const cancellation = AbortSignal.any([signal, stop.signal])
        while (pos < buf.length) {
            cancellation.throwIfAborted()
            const from = start + pos
            const to = Math.min(end, from + span - 1)
            const timeout = AbortSignal.timeout(60000)
            const active = AbortSignal.any([cancellation, timeout])
            try {
                const { res, url } = await request(failures ? new URL(asset.url) : source, from, active, to)
                try {
                    if (res.statusCode !== 206 || res.headers['content-range'] !== 'bytes ' + from + '-' + to + '/' + asset.size) {
                        throw Error('分段下载响应无效 HTTP ' + res.statusCode)
                    }
                    source = url
                    let cursor = pos
                    for await (const bytes of res) {
                        if (start + cursor + bytes.length > to + 1) throw Error('下载区间超出预期')
                        buf.set(bytes, cursor)
                        cursor += bytes.length
                    }
                    if (start + cursor !== to + 1) throw Error('下载区间不完整')
                    pos = cursor
                    failures = 0
                } finally { res.destroy() }
            } catch (e) {
                cancellation.throwIfAborted()
                if (++failures >= 5) throw e
                // Retry only unconfirmed bytes, with smaller ranges on slow connections.
                span = Math.max(256 * 1024, span / 2)
                await delay(500 * 2 ** (failures - 1), undefined, { signal: cancellation })
            }
        }
        return buf
    }
    const pending: Promise<Buffer | Error>[] = []
    let next = offset
    progress(offset, asset.size)
    try {
        while (offset < asset.size) {
            while (pending.length < 6 && next < asset.size) {
                pending.push(part(next).catch((e: Error) => e))
                next += chunk
            }
            const data = await pending.shift()!
            signal.throwIfAborted()
            if (!Buffer.isBuffer(data)) throw data
            await appendFile(partial, data)
            offset += data.length
            progress(offset, asset.size)
        }
    } finally {
        stop.abort()
        await Promise.allSettled(pending)
    }
}

// Keep only a partial file until the whole asset (including any resumed prefix) is verified.
export async function downloadWhisperAsset(asset: WhisperAsset, partial: string, signal: AbortSignal,
    progress: (bytes: number, total: number) => void) {
    let offset = existsSync(partial) ? statSync(partial).size : 0
    if (offset > asset.size) {
        await rm(partial)
        offset = 0
    }
    if (offset < asset.size && asset.size > 256 * 1024 * 1024) {
        await downloadRanges(asset, partial, offset, signal, progress)
    } else if (offset < asset.size) {
        const { res } = await request(new URL(asset.url), offset, signal)
        try {
            if (res.statusCode === 200) offset = 0
            else if (res.statusCode === 206) {
                const expected = 'bytes ' + offset + '-' + (asset.size - 1) + '/' + asset.size
                if (res.headers['content-range'] !== expected) throw Error('下载区间不匹配，已保留原进度')
            } else throw Error('下载失败 HTTP ' + res.statusCode)
            if (res.headers['content-length'] && Number(res.headers['content-length']) !== asset.size - offset) {
                throw Error('下载文件大小不匹配')
            }
            progress(offset, asset.size)
            let last = 0
            const count = new Transform({
                transform(chunk, _, done) {
                    offset += chunk.length
                    if (offset > asset.size) return done(Error('下载文件超出预期大小'))
                    if (Date.now() - last > 250) {
                        progress(offset, asset.size)
                        last = Date.now()
                    }
                    done(null, chunk)
                }
            })
            await pipeline(res, count, createWriteStream(partial, { flags: offset ? 'a' : 'w' }), { signal })
        } finally {
            res.destroy()
        }
    }
    if (statSync(partial).size !== asset.size) throw Error('下载中断，可继续下载')
    const hash = createHash('sha256')
    for await (const data of createReadStream(partial, { signal })) hash.update(data)
    signal.throwIfAborted()
    if (hash.digest('hex') !== asset.sha256) {
        await rm(partial)
        throw Error('下载文件 SHA256 校验失败，请重新下载')
    }
    progress(asset.size, asset.size)
}
