/**
 * 基于 whisper.cpp 的语音转文字服务（支持 GPU 加速）
 * 使用 node-whisper 包装 whisper.cpp
 */
import { join } from 'path'
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync, renameSync } from 'fs'
import { spawn } from 'child_process'
import { downloadWhisperAsset } from './whisperDownload'
import { missingWhisperGpuFiles, whisperGpuDir } from './whisperGpu'
import { getAppPath, getTempPath, getUserDataPath, isElectronPackaged } from './runtimePaths'

interface ModelConfig {
    name: string
    filename: string
    size: number
    sha256: string
    sizeLabel: string
    quality: string
}

const DOWNLOAD_CANCELLED_MESSAGE = '下载已暂停'

const MODELS = {
    tiny: {
        name: 'tiny',
        filename: 'ggml-tiny.bin',
        size: 77691713,
        sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21',
        sizeLabel: '75 MB',
        quality: '一般'
    },
    base: {
        name: 'base',
        filename: 'ggml-base.bin',
        size: 147951465,
        sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
        sizeLabel: '145 MB',
        quality: '良好'
    },
    small: {
        name: 'small',
        filename: 'ggml-small.bin',
        size: 487601967,
        sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
        sizeLabel: '488 MB',
        quality: '优秀'
    },
    medium: {
        name: 'medium',
        filename: 'ggml-medium.bin',
        size: 1533763059,
        sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208',
        sizeLabel: '1.5 GB',
        quality: '很好'
    },
    'large-v3': {
        name: 'large-v3',
        filename: 'ggml-large-v3.bin',
        size: 3095033483,
        sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2',
        sizeLabel: '3.1 GB',
        quality: '极好'
    },
    'large-v3-turbo': {
        name: 'large-v3-turbo',
        filename: 'ggml-large-v3-turbo.bin',
        size: 1624555275,
        sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
        sizeLabel: '1.62 GB',
        quality: '极好（推荐）'
    },
    'large-v3-turbo-q5': {
        name: 'large-v3-turbo-q5',
        filename: 'ggml-large-v3-turbo-q5_0.bin',
        size: 574041195,
        sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
        sizeLabel: '540 MB',
        quality: '极好（量化版）'
    },
    'large-v3-turbo-q8': {
        name: 'large-v3-turbo-q8',
        filename: 'ggml-large-v3-turbo-q8_0.bin',
        size: 874188075,
        sha256: '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1',
        sizeLabel: '835 MB',
        quality: '极好（高质量量化）'
    }
} satisfies Record<string, ModelConfig>

export type WhisperModelType = keyof typeof MODELS

export function requireWhisperModel(value: string): WhisperModelType {
    if (!Object.prototype.hasOwnProperty.call(MODELS, value)) throw new Error('不支持的 Whisper 模型')
    return value as WhisperModelType
}

type WavBufferInput = Buffer | ArrayBuffer | ArrayBufferView

function normalizeWavBuffer(wavData: WavBufferInput): Buffer {
    if (Buffer.isBuffer(wavData)) {
        return wavData
    }

    if (ArrayBuffer.isView(wavData)) {
        return Buffer.from(wavData.buffer, wavData.byteOffset, wavData.byteLength)
    }

    return Buffer.from(wavData)
}

export class VoiceTranscribeServiceWhisper {
    private modelsDir: string
    private whisperExe: string
    private whisperDir: string
    private readonly bundledDir: string
    private useGPU: boolean = false
    private downloadCancels = new Map<string, AbortController>()

    constructor() {
        this.modelsDir = join(getUserDataPath(), 'whisper-models')
        
        // whisper.cpp 的可执行文件路径
        let resourcesPath: string
        
        if (isElectronPackaged()) {
            resourcesPath = join(process.resourcesPath || getAppPath(), 'resources', 'whisper')
        } else {
            resourcesPath = join(getAppPath(), 'resources', 'whisper')
        }
        
        this.bundledDir = resourcesPath
        const cliExe = join(resourcesPath, 'whisper-cli.exe')
        const mainExe = join(resourcesPath, 'main.exe')
        
        this.whisperExe = existsSync(cliExe) ? cliExe : mainExe
        this.whisperDir = resourcesPath
        
        if (!existsSync(this.modelsDir)) {
            mkdirSync(this.modelsDir, { recursive: true })
        }
    }

    /**
     * 设置 GPU 组件目录（从用户配置的缓存目录）
     */
    setGPUComponentsDir(cachePath: string) {
        const gpuDir = cachePath ? whisperGpuDir(cachePath) : ''
        const missing = gpuDir ? missingWhisperGpuFiles(gpuDir) : ['whisper-cli.exe']
        this.whisperDir = missing.length ? this.bundledDir : gpuDir
        const cli = join(this.whisperDir, 'whisper-cli.exe')
        this.whisperExe = existsSync(cli) ? cli : join(this.whisperDir, 'main.exe')
        return missing
    }

    /**
     * 检测 GPU 支持
     */
    async detectGPU(): Promise<{
        available: boolean
        provider: string
        info: string
    }> {
        try {
            if (!existsSync(this.whisperExe)) {
                return {
                    available: false,
                    provider: 'CPU',
                    info: 'Whisper 可执行文件不存在'
                }
            }

            // 检测 NVIDIA GPU
            const execFile = (await import('node:util')).promisify((await import('node:child_process')).execFile)
            try {
                const { stdout: output } = await execFile('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
                    encoding: 'utf-8',
                    timeout: 3000,
                    windowsHide: true
                })
                
                const gpuName = output.trim()
                
                if (gpuName) {
                    // 检查是否有 CUDA DLL
                    const cudaDll = join(this.whisperDir, 'ggml-cuda.dll')
                    
                    if (existsSync(cudaDll)) {
                        this.useGPU = true
                        return {
                            available: true,
                            provider: 'NVIDIA CUDA',
                            info: `GPU: ${gpuName} (支持 CUDA 加速)`
                        }
                    } else {
                        return {
                            available: false,
                            provider: 'CPU',
                            info: `检测到 ${gpuName}，但缺少 CUDA 支持文件`
                        }
                    }
                }
            } catch (e) {
                // nvidia-smi 命令失败，继续检查 CPU 模式
            }

            // 检查是否有 CPU DLL
            const cpuDll = join(this.whisperDir, 'ggml-cpu.dll')
            
            if (existsSync(cpuDll) || existsSync(join(this.whisperDir, 'ggml-cpu-x64.dll'))) {
                this.useGPU = false
                return {
                    available: false,
                    provider: 'CPU',
                    info: '未检测到 NVIDIA GPU，将使用 CPU 模式（仍比 SenseVoice 快）'
                }
            }

            return {
                available: false,
                provider: 'CPU',
                info: 'GPU 不可用，将使用 CPU'
            }
        } catch (error) {
            console.error('[Whisper] GPU 检测失败:', error)
            return {
                available: false,
                provider: 'CPU',
                info: `GPU 检测失败: ${error}`
            }
        }
    }

    /**
     * 检查模型状态
     */
    async getModelStatus(modelType: keyof typeof MODELS = 'small'): Promise<{
        exists: boolean
        modelPath?: string
        sizeBytes?: number
        partialBytes?: number
        error?: string
    }> {
        const config = MODELS[modelType]
        const modelPath = join(this.modelsDir, config.filename)

        const stats = statSync(modelPath, { throwIfNoEntry: false })
        const partial = statSync(modelPath + '.tmp', { throwIfNoEntry: false })
        const partialBytes = partial?.isFile() && partial.size <= config.size ? partial.size : 0
        if (!stats) return { exists: false, partialBytes }
        if (!stats.isFile() || stats.size !== config.size) {
            return { exists: false, sizeBytes: stats.size, partialBytes, error: '模型大小异常，请重新下载' }
        }
        return {
            exists: true,
            modelPath,
            sizeBytes: stats.size
        }
    }

    /**
     * 清除指定模型
     */
    async clearModel(modelType: keyof typeof MODELS = 'small'): Promise<{ success: boolean; error?: string }> {
        try {
            const config = MODELS[modelType]
            const modelPath = join(this.modelsDir, config.filename)

            if (this.downloadCancels.has(String(modelType))) return { success: false, error: '请先暂停下载' }
            if (existsSync(modelPath + '.tmp')) unlinkSync(modelPath + '.tmp')
            if (existsSync(modelPath)) {
                unlinkSync(modelPath)
            }

            return { success: true }
        } catch (error) {
            console.error('[Whisper] 清除模型失败:', error)
            return { success: false, error: String(error) }
        }
    }

    /**
     * 语音转文字
     */
    async transcribeWavBuffer(
        wavData: WavBufferInput,
        modelType: keyof typeof MODELS = 'small',
        language: string = 'auto'
    ): Promise<{ success: boolean; transcript?: string; error?: string }> {
        const config = MODELS[modelType]
        const modelPath = join(this.modelsDir, config.filename)

        if (!existsSync(modelPath)) {
            return { success: false, error: '模型文件不存在，请先下载模型' }
        }
        if (statSync(modelPath).size !== config.size) {
            return { success: false, error: '模型大小异常，请重新下载' }
        }

        if (!existsSync(this.whisperExe)) {
            return { 
                success: false, 
                error: `Whisper 可执行文件不存在: ${this.whisperExe}\n请重新安装完整版客户端，或在开发目录运行 node scripts/setup-whisper-win.cjs`
            }
        }

        let tempWavPath: string | null = null
        let txtPath: string | null = null

        try {
            // 保存临时 WAV 文件
            tempWavPath = join(getTempPath(), `whisper_${Date.now()}.wav`)
            writeFileSync(tempWavPath, normalizeWavBuffer(wavData))
            txtPath = tempWavPath + '.txt'

            // 构建命令参数
            const args = [
                '-m', modelPath,
                '-f', tempWavPath,
                '-l', language,
                '-t', '4', // 线程数
                '-nt', // 不输出时间戳
                '-otxt' // 输出文本到 .txt 文件
            ]

            // 注意：-ng 是 "no-gpu"，我们不加这个参数就会自动使用 GPU
            // 如果不想用 GPU，才加 -ng

            // 执行 whisper
            const result = await this.runWhisper(args)

            if (result.success) {
                // 优先从 .txt 文件读取结果
                let transcript = ''
                
                if (existsSync(txtPath)) {
                    const { readFileSync } = require('fs')
                    transcript = readFileSync(txtPath, 'utf-8').trim()
                }
                
                // 如果 .txt 文件为空，尝试从 stdout 提取
                if (!transcript && result.text) {
                    transcript = result.text
                }
                
                if (transcript) {
                    return { success: true, transcript }
                } else {
                    console.error('[Whisper] 识别结果为空')
                    return { success: false, error: '识别结果为空' }
                }
            } else {
                console.error('[Whisper] 识别失败:', result.error)
                const corrupt = /unknown tensor|invalid model|not a valid/i.test(result.error || '')
                if (/out of memory|failed to allocate|cudaMalloc failed/i.test(result.error || '')) {
                    return { success: false, error: '内存或显存不足，请关闭 GPU 加速或改用较小的模型。' }
                }
                return {
                    success: false,
                    error: corrupt
                        ? '模型文件已损坏（多为下载中断或续传错位所致）。请在设置里清除该 Whisper 模型后重新下载。'
                        : result.error
                }
            }
        } catch (error) {
            console.error('[Whisper] 异常:', error)
            return { success: false, error: String(error) }
        } finally {
            // 清理临时文件
            try {
                if (tempWavPath && existsSync(tempWavPath)) {
                    unlinkSync(tempWavPath)
                }
                if (txtPath && existsSync(txtPath)) {
                    unlinkSync(txtPath)
                }
            } catch (e) {
                console.warn('[Whisper] 清理临时文件失败:', e)
            }
        }
    }

    /**
     * 运行 whisper 命令
     */
    private runWhisper(args: string[]): Promise<{ success: boolean; text?: string; error?: string }> {
        return new Promise((resolve) => {
            const process = spawn(this.whisperExe, args, {
                windowsHide: true
            })

            let stdout = ''
            let stderr = ''

            process.stdout?.on('data', (data) => {
                stdout += data.toString()
            })

            process.stderr?.on('data', (data) => {
                stderr += data.toString()
            })

            process.on('close', (code) => {
                if (code === 0) {
                    // 从输出中提取文本
                    const text = this.extractText(stdout)
                    resolve({ success: true, text })
                } else {
                    resolve({ success: false, error: stderr || '识别失败' })
                }
            })

            process.on('error', (error) => {
                resolve({ success: false, error: String(error) })
            })
        })
    }

    /**
     * 从输出中提取文本
     */
    private extractText(output: string): string {
        // whisper.cpp 的输出格式有多种可能：
        // 1. 带时间戳: [00:00:00.000 --> 00:00:05.000] 文本
        // 2. 不带时间戳(-nt): 直接输出文本
        const lines = output.split('\n')
        const textLines: string[] = []

        for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed) continue
            
            // 跳过日志行
            if (trimmed.startsWith('[') && !trimmed.includes('-->')) {
                continue
            }
            
            // 匹配带时间戳的格式: [00:00:00.000 --> 00:00:05.000] 文本
            const timestampMatch = trimmed.match(/\[[\d:.]+\s+-->\s+[\d:.]+\]\s+(.+)/)
            if (timestampMatch) {
                textLines.push(timestampMatch[1].trim())
                continue
            }
            
            // 如果不是日志行且不为空，直接作为文本
            if (!trimmed.startsWith('whisper_') && 
                !trimmed.startsWith('system_info:') &&
                !trimmed.includes('processing') &&
                !trimmed.includes('load time') &&
                trimmed.length > 0) {
                textLines.push(trimmed)
            }
        }

        return textLines.join(' ').trim()
    }

    /**
     * 下载模型（使用 GGML 格式）
     */
    async downloadModel(
        modelType: keyof typeof MODELS,
        onProgress?: (progress: { downloadedBytes: number; totalBytes?: number; percent?: number }) => void
    ): Promise<{ success: boolean; error?: string }> {
        const existingCancel = this.downloadCancels.get(String(modelType))
        if (existingCancel) {
            return { success: false, error: '该 Whisper 模型正在下载' }
        }

        const cancelState = new AbortController()
        this.downloadCancels.set(String(modelType), cancelState)

        try {
            const config = MODELS[modelType]
            const modelPath = join(this.modelsDir, config.filename)

            // 使用 ModelScope iceCream2025 仓库（已验证可用）
            const url = `https://modelscope.cn/models/iceCream2025/whisper.cpp/resolve/master/${config.filename}`

            const partial = modelPath + '.tmp'
            await downloadWhisperAsset({ url, size: config.size, sha256: config.sha256 }, partial, cancelState.signal,
                (downloadedBytes, totalBytes) => onProgress?.({
                    downloadedBytes, totalBytes, percent: Math.min(99, downloadedBytes / totalBytes * 100)
                }))
            cancelState.signal.throwIfAborted()
            renameSync(partial, modelPath)
            onProgress?.({ downloadedBytes: config.size, totalBytes: config.size, percent: 100 })
            return { success: true }
        } catch (error) {
            if (cancelState.signal.aborted) {
                return { success: false, error: DOWNLOAD_CANCELLED_MESSAGE }
            }
            console.error('[Whisper] 下载失败:', error)
            return { success: false, error: String(error) }
        } finally {
            this.downloadCancels.delete(String(modelType))
        }
    }

    cancelDownloadModel(modelType: keyof typeof MODELS): { success: boolean; cancelled: boolean; error?: string } {
        const cancelState = this.downloadCancels.get(String(modelType))
        if (!cancelState) {
            return { success: true, cancelled: false, error: '没有正在下载的 Whisper 模型' }
        }

        cancelState.abort()
        return { success: true, cancelled: true }
    }

    dispose() {
        for (const controller of this.downloadCancels.values()) controller.abort()
    }
}

export const voiceTranscribeServiceWhisper = new VoiceTranscribeServiceWhisper()
