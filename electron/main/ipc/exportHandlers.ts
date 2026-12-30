import { handleTrusted } from './trustedHandler'
import { registerFnosHandlers } from './fnosHandlers'
import { BrowserWindow, app } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { exportProcessService } from '../../services/exportProcessService'
import type { ExportOptions, MomentsExportOptions } from '../../services/exportService'
import type { DatabaseExportContext } from '../../services/databaseExportService'
import type { MainProcessContext } from '../context'

/**
 * 导出 IPC —— 薄转发层。
 *
 * 全部导出执行都在 exportProcessService 持有的独立 utilityProcess 内完成，
 * 主进程只接收 renderer 请求 → 转发 worker → 把进度回传给原发起 renderer。
 * silk-wasm 解码、fs 同步写盘、JSON.stringify 大对象都不再阻塞主进程事件循环。
 * channel 名/参数顺序/返回形状/preload 全部不变，renderer 零改动。
 */
function genRequestId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function readDatabaseExportContext(ctx: MainProcessContext): DatabaseExportContext {
  const configService = ctx.getConfigService()
  const dbPath = String(configService?.get('dbPath') || '').trim()
  const wxid = String(configService?.get('myWxid') || '').trim()
  const decryptKey = String(configService?.get('decryptKey') || '').trim()

  return {
    dbPath,
    wxid,
    hasDecryptKey: /^[0-9a-fA-F]{64}$/.test(decryptKey)
  }
}

export function registerExportHandlers(ctx: MainProcessContext): void {
  registerFnosHandlers(ctx)
  handleTrusted('export:exportSessions', async (event, sessionIds: string[], outputDir: string, options: ExportOptions) => {
    const requestId = genRequestId('sessions')
    if (options.format === 'pdf') {
      const temp = await fs.mkdtemp(path.join(app.getPath('temp'), 'cloudlight-print-'))
      try {
        const result = await exportProcessService.exportSessions(requestId, sessionIds, temp,
          { format: 'pdf', dateRange: options.dateRange }, p => event.sender.send('export:progress', p))
        const outputPaths: string[] = []
        for (const source of result.outputPaths ?? []) {
          if (path.dirname(source) !== temp || !source.endsWith('.html')) continue
          const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, nodeIntegration: false } })
          try {
            await win.loadFile(source)
            const target = path.join(outputDir, path.basename(source, '.html') + '.pdf')
            await fs.writeFile(target, await win.webContents.printToPDF({ pageSize: 'A4' }), { flag: 'wx' })
            outputPaths.push(target)
          } catch (error) {
            result.error = String(error)
          } finally {
            win.destroy()
          }
        }
        return { success: outputPaths.length > 0, outputPaths, error: result.error,
          successCount: outputPaths.length, failCount: sessionIds.length - outputPaths.length }
      } finally {
        await fs.rm(temp, { recursive: true, force: true })
      }
    }
    return exportProcessService.exportSessions(
      requestId,
      sessionIds,
      outputDir,
      options,
      (progress) => event.sender.send('export:progress', progress),
    )
  })

  handleTrusted('export:exportSession', async (event, sessionId: string, outputPath: string, options: ExportOptions) => {
    const requestId = genRequestId('session')
    return exportProcessService.exportSession(
      requestId,
      sessionId,
      outputPath,
      options,
      (progress) => event.sender.send('export:progress', progress),
    )
  })

  handleTrusted('export:exportContacts', async (event, outputDir: string, options: any) => {
    const requestId = genRequestId('contacts')
    return exportProcessService.exportContacts(
      requestId,
      outputDir,
      options,
      (progress) => event.sender.send('export:progress', progress),
    )
  })

  handleTrusted('export:exportMoments', async (event, outputDir: string, options: MomentsExportOptions) => {
    const requestId = genRequestId('moments')
    return exportProcessService.exportMoments(
      requestId,
      outputDir,
      options,
      (progress) => event.sender.send('export:progress', progress),
    )
  })

  // 数据库导出（解密落地）
  handleTrusted('export:scanDatabases', async () => {
    const context = readDatabaseExportContext(ctx)
    return exportProcessService.scanDatabases(context)
  })

  handleTrusted('export:exportDatabases', async (event, selectedPaths: string[], outputDir: string) => {
    const requestId = genRequestId('databases')
    const context = readDatabaseExportContext(ctx)
    return exportProcessService.exportDatabases(
      requestId,
      selectedPaths,
      outputDir,
      context,
      (progress) => event.sender.send('export:progress', progress),
    )
  })

  // 数据分析相关
}
