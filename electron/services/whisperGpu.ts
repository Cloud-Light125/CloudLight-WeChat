import { join } from 'node:path'
import { createWriteStream, existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { downloadWhisperAsset } from './whisperDownload'

const release = 'b5907-cuda12'
const asset = {
    url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip',
    size: 735571214,
    sha256: '34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039'
}

export function missingWhisperGpuFiles(dir: string): string[] {
    const files = [
        'whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cuda.dll',
        'cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll'
    ]
    const present = (name: string) => {
        const file = statSync(join(dir, name), { throwIfNoEntry: false })
        return file?.isFile() && file.size > 0
    }
    if (!present('ggml-cpu-x64.dll')) files.push('ggml-cpu.dll')
    return files.filter(name => !present(name))
}

export function whisperGpuDir(cache: string) {
    const legacy = join(cache, 'whisper-gpu')
    const installed = join(legacy, release)
    return existsSync(installed) ? installed : legacy
}

export async function installWhisperGpu(cache: string, signal: AbortSignal,
    report: (label: string, percent: number) => void) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('此 CUDA 组件仅支持 Windows x64')
    const root = join(cache, 'whisper-gpu')
    const zip = join(root, release + '.zip.tmp')
    const installed = join(root, release)
    await mkdir(root, { recursive: true })
    await downloadWhisperAsset(asset, zip, signal, (bytes, total) => {
        report('下载 CUDA 组件 ' + (bytes / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MiB', bytes / total * 90)
    })
    const stage = await mkdtemp(join(root, '.install-'))
    try {
        // Stream individual runtime files only. The full archive exceeds 700 MiB.
        const archive: { files: { path: string; stream(): Readable }[] } = await require('unzipper').Open.file(zip)
        const files = archive.files.filter(f => /^Release\/(whisper-cli\.exe|(?:whisper|ggml(?:-[\w-]+)?|cu\w+|nv\w+|SDL2)\.dll)$/.test(f.path))
        for (const [index, file] of files.entries()) {
            signal.throwIfAborted()
            const name = file.path.slice('Release/'.length)
            report('正在安装 ' + name, 90 + 9 * index / files.length)
            await pipeline(file.stream(), createWriteStream(join(stage, name), { flags: 'wx' }), { signal })
        }
        const missing = missingWhisperGpuFiles(stage)
        if (missing.length) throw Error('GPU 组件不完整，缺少 ' + missing.join(', '))
        signal.throwIfAborted()
        // Never replace the legacy user directory. Roll back this managed version on failure.
        const backup = stage + '.previous'
        const replace = existsSync(installed)
        if (replace) {
            const managed = new Set(files.map(file => file.path.slice('Release/'.length)))
            const existing = await readdir(installed, { withFileTypes: true })
            if (existing.some(f => !f.isFile() || !managed.has(f.name))) {
                throw Error('GPU 版本目录中存在额外文件，已保留原目录')
            }
        }
        if (replace) await rename(installed, backup)
        try {
            await rename(stage, installed)
        } catch (err) {
            if (replace) await rename(backup, installed)
            throw err
        }
        if (replace) await rm(backup, { recursive: true, force: true })
        await rm(zip, { force: true })
    } finally {
        await rm(stage, { recursive: true, force: true, maxRetries: 3 })
    }
}
