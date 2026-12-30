import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Dpapi } from '@primno/dpapi'

// ConfigService also runs in standalone MCP and utility processes without Electron safeStorage.
export const sharedSecrets = new Set([
  'accounts', 'decryptKey', 'imageXorKey', 'imageAesKey', 'emoticonKeyString',
  'mcpProxyToken', 'sttOnlineApiKey', 'aiProviderConfigs', 'relayOneManagedKeys',
  'embeddingConfig', 'rerankConfig', 'ttsConfig', 'imageGenConfig', 'aiConfigPresets'
])

const KEYCHAIN_SERVICE = 'com.ciphertalk.app.shared'
const KEYCHAIN_ACCOUNT = 'master-key'
let posixKey: Buffer | undefined

function loadMacKeychainKey(): Buffer {
  try {
    const existing = execFileSync('/usr/bin/security', [
      'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (/^[0-9a-f]{64}$/i.test(existing)) return Buffer.from(existing, 'hex')
  } catch { /* Not created yet. */ }
  const generated = randomBytes(32)
  execFileSync('/usr/bin/security', [
    'add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', generated.toString('hex')
  ], { stdio: 'ignore' })
  return generated
}

function loadLinuxKey(): Buffer {
  try {
    const existing = execFileSync('secret-tool', [
      'lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (/^[0-9a-f]{64}$/i.test(existing)) return Buffer.from(existing, 'hex')
  } catch { /* Try storing or falling back to 0600 key file. */ }
  const generated = randomBytes(32)
  try {
    execFileSync('secret-tool', [
      'store', '--label=CloudLight WeChat Shared Storage', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT
    ], { input: generated.toString('hex'), stdio: ['pipe', 'ignore', 'ignore'] })
    return generated
  } catch {
    const configDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'cloudlight-wechat')
    const keyFile = path.join(configDir, 'shared-storage.key')
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
    if (!fs.existsSync(keyFile)) {
      fs.writeFileSync(keyFile, generated, { flag: 'wx', mode: 0o600 })
      return generated
    }
    const stored = fs.readFileSync(keyFile)
    if (stored.length !== 32) throw new Error('Linux 凭据密钥文件损坏')
    return stored
  }
}

function getPosixKey(): Buffer {
  if (posixKey) return posixKey
  posixKey = process.platform === 'darwin' ? loadMacKeychainKey() : loadLinuxKey()
  return posixKey
}

export function encryptAesGcmEnvelope(aad: string, plaintext: string, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const bytes = Buffer.from(plaintext, 'utf8')
  try {
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()])
    return JSON.stringify({ aesGcmV1: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64') })
  } finally {
    bytes.fill(0)
  }
}

export function decryptAesGcmEnvelope(aad: string, encoded: string, key: Buffer) {
  const buf = Buffer.from(encoded, 'base64')
  if (buf.length < 28) throw new Error('加密凭据格式无效')
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(buf.subarray(12, 28))
  const bytes = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()])
  try {
    return JSON.parse(bytes.toString('utf8'))
  } finally {
    bytes.fill(0)
  }
}

// Keep DPAPI in a Node-API binding so startup never registers Koffi FFI teardown hooks.
export function encodeShared(key: string, value: unknown): string {
  const raw = JSON.stringify(value)
  if (!sharedSecrets.has(key)) return raw
  if (process.platform === 'win32') {
    const bytes = Buffer.from(raw)
    try {
      return JSON.stringify({ dpapiV1: Buffer.from(Dpapi.protectData(bytes, null, 'CurrentUser')).toString('base64') })
    } finally {
      bytes.fill(0)
    }
  }
  return encryptAesGcmEnvelope(key, raw, getPosixKey())
}

export function decodeShared(key: string, raw: string) {
  const item = JSON.parse(raw)
  if (!sharedSecrets.has(key)) return item
  if (typeof item?.dpapiV1 === 'string') {
    if (process.platform !== 'win32') throw new Error('请使用原 Windows 账号打开此配置')
    const bytes = Dpapi.unprotectData(Buffer.from(item.dpapiV1, 'base64'), null, 'CurrentUser')
    try {
      return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'))
    } finally {
      bytes.fill(0)
    }
  }
  if (typeof item?.aesGcmV1 === 'string') {
    if (process.platform === 'win32') throw new Error('请使用原 macOS/Linux 账号打开此配置')
    return decryptAesGcmEnvelope(key, item.aesGcmV1, getPosixKey())
  }
  return item
}
