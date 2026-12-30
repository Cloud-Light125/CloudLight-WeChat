let safeStorage: typeof import('electron').safeStorage | undefined

export function initializePrivateStorage(storage: typeof import('electron').safeStorage) {
  safeStorage = storage
}

// Only for data owned by the Electron main process.
export const privateSettings = new Set([
  'agentToolApprovalSecret', 'agentToolApprovalSignatures', 'remoteDevices',
  'remoteGatewayToken', 'remotePairingPasswordHash', 'remotePairingId'
])

export function seal(value: unknown): string {
  if (!safeStorage?.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('系统凭据存储不可用')
  }
  return JSON.stringify({ encryptedV1: safeStorage.encryptString(JSON.stringify(value)).toString('base64') })
}

export function unseal(raw: string) {
  const data = JSON.parse(raw)
  if (typeof data?.encryptedV1 !== 'string') return data
  if (!safeStorage) throw new Error('凭据仅供主进程使用')
  return JSON.parse(safeStorage.decryptString(Buffer.from(data.encryptedV1, 'base64')))
}
