import { BrowserWindow, ipcMain } from 'electron'
import { installWhisperGpu, missingWhisperGpuFiles, whisperGpuDir } from '../../services/whisperGpu'
import { voiceTranscribeService } from '../../services/voiceTranscribeService'
import { voiceTranscribeServiceOnline } from '../../services/voiceTranscribeServiceOnline'
import { requireWhisperModel, voiceTranscribeServiceWhisper } from '../../services/voiceTranscribeServiceWhisper'
import { sttRuntimeService } from '../../services/sttRuntimeService'
import type { MainProcessContext } from '../context'

const GPU_DOWNLOAD_CANCELLED_MESSAGE = '下载已暂停'
let gpuComponentsDownloadCancelState: AbortController | null = null

/**
 * 语音转文字 IPC。
 * 下载、转写、GPU 组件安装进度事件都绑定原 channel，避免前端进度条失联。
 */
export function registerSttHandlers(ctx: MainProcessContext): void {
  ipcMain.handle('stt:getModelStatus', async () => {
    try {
      return await voiceTranscribeService.getModelStatus()
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  // 下载模型
  ipcMain.handle('stt:downloadModel', async (event) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender)
      return await voiceTranscribeService.downloadModel((progress) => {
        win?.webContents.send('stt:downloadProgress', progress)
      })
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  ipcMain.handle('stt:cancelDownloadModel', async () => {
    try {
      return voiceTranscribeService.cancelDownloadModel()
    } catch (e) {
      return { success: false, cancelled: false, error: String(e) }
    }
  })

  // 转写音频
  ipcMain.handle('stt:transcribe', async (event, wavBase64: string, sessionId: string, createTime: number, force?: boolean, localId?: number) => {
    try {
      const wavData = Buffer.from(wavBase64, 'base64')
      const win = BrowserWindow.fromWebContents(event.sender)
      const result = await sttRuntimeService.transcribeWavBuffer(wavData, {
        cache: { sessionId, createTime, localId, force },
        onPartial: (text) => {
          win?.webContents.send('stt:partialResult', text)
        }
      })

      return result
    } catch (e) {
      console.error('[Main] stt:transcribe 异常:', e)
      return { success: false, error: String(e) }
    }
  })

  // 转写临时录音（不走缓存，给语音对话「按住说话」用）
  ipcMain.handle('stt:transcribeBuffer', async (_, wavBase64: string) => {
    try {
      const wavData = Buffer.from(wavBase64 || '', 'base64')
      if (wavData.length === 0) return { success: false, error: '音频数据为空' }
      return await sttRuntimeService.transcribeWavBuffer(wavData, {})
    } catch (e) {
      console.error('[Main] stt:transcribeBuffer 异常:', e)
      return { success: false, error: String(e) }
    }
  })

  // 获取缓存的转写结果
  ipcMain.handle('stt:getCachedTranscript', async (_, sessionId: string, createTime: number, localId?: number) => {
    try {
      const transcript = voiceTranscribeService.getCachedTranscript(sessionId, createTime, localId)
      return { success: true, transcript }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  // 更新转写缓存
  ipcMain.handle('stt:updateTranscript', async (_, sessionId: string, createTime: number, transcript: string, localId?: number) => {
    try {
      voiceTranscribeService.saveTranscriptCache(sessionId, createTime, transcript, false, localId)
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  ipcMain.handle('stt-online:test-config', async (_, overrides?: {
    provider?: 'openai-compatible' | 'aliyun-qwen-asr' | 'qianwen-cloud' | 'volcano-doubao' | 'custom'
    apiKey?: string
    baseURL?: string
    model?: string
    language?: string
    timeoutMs?: number
  }) => {
    try {
      return await voiceTranscribeServiceOnline.testConfig(overrides)
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  // ========== Whisper GPU 加速 ==========

  // 清除模型
  ipcMain.handle('stt:clearModel', async () => {
    return await voiceTranscribeService.clearModel()
  })

  // ========== Whisper GPU 加速 (新方案) ==========

  // Welcome windows may run without a main window. Account changes can also replace cachePath.
  function refreshWhisperRuntime(forTranscription = false) {
    if (process.platform === 'win32') {
      const config = ctx.getConfigService()
      const cpuOnly = forTranscription && config?.get('useWhisperGpu') === false
      voiceTranscribeServiceWhisper.setGPUComponentsDir(cpuOnly ? '' : config?.get('cachePath') || '')
    }
  }

  // 检测 GPU
  ipcMain.handle('stt-whisper:detect-gpu', async () => {
    try {
      refreshWhisperRuntime()
      return await voiceTranscribeServiceWhisper.detectGPU()
    } catch (e) {
      return { available: false, provider: 'CPU', info: String(e) }
    }
  })

  // 检查模型状态
  ipcMain.handle('stt-whisper:check-model', async (_, modelType: string) => {
    try {
      return await voiceTranscribeServiceWhisper.getModelStatus(requireWhisperModel(modelType))
    } catch (e) {
      return { exists: false, error: String(e) }
    }
  })

  // 下载模型
  ipcMain.handle('stt-whisper:download-model', async (event, modelType: string) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender)
      return await voiceTranscribeServiceWhisper.downloadModel(
        requireWhisperModel(modelType),
        (progress) => {
          if (win && !win.isDestroyed()) win.webContents.send('stt-whisper:download-progress', { ...progress, modelType })
        }
      )
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  ipcMain.handle('stt-whisper:cancel-download-model', async (_, modelType: string) => {
    try {
      return voiceTranscribeServiceWhisper.cancelDownloadModel(requireWhisperModel(modelType))
    } catch (e) {
      return { success: false, cancelled: false, error: String(e) }
    }
  })

  // 清除模型
  ipcMain.handle('stt-whisper:clear-model', async (_, modelType: string) => {
    try {
      return await voiceTranscribeServiceWhisper.clearModel(requireWhisperModel(modelType))
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  // 语音识别
  ipcMain.handle('stt-whisper:transcribe', async (_, wavData: Buffer | ArrayBuffer | Uint8Array, options: {
    modelType?: string
    language?: string
  }) => {
    try {
      const wavBuffer = Buffer.isBuffer(wavData)
        ? wavData
        : wavData instanceof ArrayBuffer
          ? Buffer.from(wavData)
          : Buffer.from(wavData)

      refreshWhisperRuntime(true)
      return await voiceTranscribeServiceWhisper.transcribeWavBuffer(
        wavBuffer,
        requireWhisperModel(options.modelType || ctx.getConfigService()?.get('whisperModelType') || 'small'),
        options.language || 'auto'
      )
    } catch (e) {
      return { success: false, error: String(e) }
    }
  })

  // 下载 GPU 组件
  ipcMain.handle('stt-whisper:download-gpu-components', async (event) => {
    if (gpuComponentsDownloadCancelState) return { success: false, error: 'GPU 组件正在下载' }
    const controller = new AbortController()
    gpuComponentsDownloadCancelState = controller
    try {
      const cachePath = ctx.getConfigService()?.get('cachePath')
      if (!cachePath) return { success: false, error: '请先设置缓存目录' }
      const progress = (currentFile: string, overallProgress: number) => {
        if (!event.sender.isDestroyed()) event.sender.send('stt-whisper:gpu-download-progress', {
          currentFile, fileProgress: Math.min(100, overallProgress / 0.9), overallProgress,
          completedFiles: overallProgress === 100 ? 1 : 0, totalFiles: 1
        })
      }
      await installWhisperGpu(cachePath, controller.signal, progress)
      refreshWhisperRuntime()
      progress('完成', 100)
      return { success: true }
    } catch (e) {
      if (controller.signal.aborted) return { success: false, error: GPU_DOWNLOAD_CANCELLED_MESSAGE }
      console.error('[Whisper GPU] 下载失败:', e)
      return { success: false, error: String(e) }
    } finally {
      gpuComponentsDownloadCancelState = null
    }
  })

  ipcMain.handle('stt-whisper:cancel-download-gpu-components', async () => {
    const cancelState = gpuComponentsDownloadCancelState
    if (!cancelState) {
      return { success: true, cancelled: false, error: '没有正在下载的 GPU 组件' }
    }

    cancelState.abort()
    return { success: true, cancelled: true }
  })

  // 检查 GPU 组件状态
  ipcMain.handle('stt-whisper:check-gpu-components', async () => {
    try {
      if (!ctx.getConfigService()) {
        return { installed: false, reason: '配置服务未初始化' }
      }

      const cachePath = ctx.getConfigService()?.get('cachePath')
      if (!cachePath) {
        return { installed: false, reason: '未设置缓存目录' }
      }

      const gpuDir = whisperGpuDir(cachePath)
      const missingFiles = missingWhisperGpuFiles(gpuDir)

      return {
        installed: missingFiles.length === 0,
        missingFiles,
        gpuDir
      }
    } catch (e) {
      return { installed: false, error: String(e) }
    }
  })
}
