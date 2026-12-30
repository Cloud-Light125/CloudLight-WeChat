import { handleTrusted } from './trustedHandler'
import { privateSettings } from '../../services/privateStorage'
import type { MainProcessContext } from '../context'
import { chatService } from '../../services/chatService'
import { clearMessageDbScannerCache } from '../../services/messageDbScanner'
import { snsService } from '../../services/snsService'

const privateKeys = new Set([
  ...privateSettings, 'remoteGatewayEnabled', 'remoteGatewayPort', 'remoteSignalingUrl',
  'accounts', 'localCodingAgentConfig', 'mcpProxyToken', '__proto__', 'prototype', 'constructor'
])

function checkKey(key: string) {
  if (typeof key !== 'string' || privateKeys.has(key)) throw new Error('配置项不可访问')
}

function clearStatsCaches(): void {
  clearMessageDbScannerCache()
  chatService.close()
  snsService.clearCoverCache()
}

export function registerConfigHandlers(ctx: MainProcessContext): void {
  handleTrusted('config:get', async (_, key: string) => {
    checkKey(key)
    return ctx.getConfigService()?.get(key as any)
  })

  handleTrusted('config:set', async (_, key: string, value: any) => {
    checkKey(key)
    if (key === 'agentToolApprovalPolicy' || key === 'agentCodeWorkspaceApprovalPolicy') {
      throw new Error('请通过审批设置修改权限')
    }
    const result = ctx.getConfigService()?.set(key as any, value)
    if (!/key|token|secret|password|account|provider|credential|config|^auth|^ai|^mcp|^remote/i.test(key)) {
      ctx.broadcastToWindows('config:changed', { key, value })
    }
    if (['myWxid', 'dbPath', 'decryptKey'].includes(key)) clearStatsCaches()
    return result
  })

  handleTrusted('config:getTldCache', async () => {
    return ctx.getConfigService()?.getTldCache()
  })

  handleTrusted('config:setTldCache', async (_, tlds: string[]) => {
    return ctx.getConfigService()?.setTldCache(tlds)
  })
}
