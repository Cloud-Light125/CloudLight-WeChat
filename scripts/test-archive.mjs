import { decodeShared, decryptAesGcmEnvelope, encodeShared, encryptAesGcmEnvelope } from '../electron/services/sharedStorage.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import JSZip from 'jszip'
import { backup, restore } from './archive-store.mjs'
import { catalog, merge, search, indexMedia } from './archive.mjs'
import { printable, trainingData, wordDocument } from '../electron/services/transcript.ts'
import { sameToken, readJson, BodyTooLarge } from '../electron/services/requestGuard.ts'
import { boundedQuery, inlineParams } from '../electron/services/sqlParams.ts'
import { localPath, externalUrl, within } from '../electron/main/localAccess.ts'
import { seal, unseal, initializePrivateStorage } from '../electron/services/privateStorage.ts'

test('SQLite limits, comments and quoted parameters', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE t(x); INSERT INTO t VALUES(1),(2),(3)')
    assert.equal(db.prepare(boundedQuery("SELECT 'update;' FROM t -- ?", 1)).all().length, 2)
    assert.equal(db.prepare(boundedQuery('PRAGMA table_info("t")', 3)).get().name, 'x')
    assert.throws(() => boundedQuery('SELECT 1; DELETE FROM t', 1))
    assert.equal(inlineParams("SELECT '?' /* ? */, ? -- ?", ["a'b"]), "SELECT '?' /* ? */, 'a''b' -- ?")
  } finally { db.close() }
})

test('local paths, URLs, token checks, storage and request bounds', async () => {
  assert.throws(() => externalUrl('file:///test'))
  assert.equal(externalUrl('https://example.org'), 'https://example.org/')
  assert.throws(() => localPath('relative'))
  assert.equal(within(path.resolve('data2/test'), path.resolve('data')), false)
  assert.equal(sameToken('', ''), false)
  assert.equal(sameToken('abc', 'abc'), true)
  assert.equal(sameToken('abc', 'abd'), false)
  assert.deepEqual(await readJson(Readable.from(['{"a":', '1}'])), { a: 1 })
  await assert.rejects(readJson(Readable.from([Buffer.alloc(4194304), 'x'])), BodyTooLarge)
  const profile = [{ wxid: 'synthetic', decryptKey: 'synthetic-key' }]
  const stored = encodeShared('accounts', profile)
  assert.ok(!stored.includes('synthetic-key'))
  assert.deepEqual(decodeShared('accounts', stored), profile)
  assert.deepEqual(decodeShared('accounts', JSON.stringify(profile)), profile)
  const gcmKey = Buffer.alloc(32, 7)
  const gcmEnvelope = JSON.parse(encryptAesGcmEnvelope('accounts', JSON.stringify(profile), gcmKey))
  assert.ok(!gcmEnvelope.aesGcmV1.includes('synthetic-key'))
  assert.deepEqual(decryptAesGcmEnvelope('accounts', gcmEnvelope.aesGcmV1, gcmKey), profile)
  assert.throws(() => decryptAesGcmEnvelope('wrong-key', gcmEnvelope.aesGcmV1, gcmKey))
  assert.throws(() => seal('demo'))
  initializePrivateStorage({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test',
    encryptString: s => Buffer.from(s), decryptString: b => b.toString() })
  assert.deepEqual(unseal(seal({ test: 1 })), { test: 1 })
  assert.equal(unseal('"legacy"'), 'legacy')
})

test('ChatLab merge, export, search and authenticated incremental restore', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudlight-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'exports'), target = path.join(dir, 'store')
  fs.mkdirSync(source)
  const chat = { chatlab: {}, meta: { name: '测试', ownerId: 'me', sessionId: 'other' }, members: [], messages: [
    { sender: 'other', timestamp: 1, type: 0, content: '<hello>', platformMessageId: '9900000000000000001' },
    { sender: 'me', timestamp: 2, type: 0, content: '收到' }
  ] }
  const json = path.join(source, 'chat.json')
  fs.writeFileSync(json, JSON.stringify(chat))
  const merged = merge([json, json])
  assert.equal(merged.messages.length, 2)
  const catalogPath = path.join(dir, 'timeline.sqlite')
  assert.equal(catalog(catalogPath, [json, json]), 2)
  assert.equal([...search(catalogPath, '收到')].length, 1)
  const other = path.join(dir, 'other.json')
  fs.writeFileSync(other, JSON.stringify({ ...chat, meta: { ...chat.meta, ownerId: 'other' } }))
  assert.throws(() => merge([json, other]))
  assert.equal(JSON.parse(trainingData(merged, 'sharegpt')).conversations[1].value, '收到')
  assert.equal(JSON.parse(trainingData(merged, 'alpaca')).instruction, '<hello>')
  assert.match(printable(merged), /&lt;hello&gt;/)
  const zip = await JSZip.loadAsync(await wordDocument(merged))
  assert.match(await zip.file('word/document.xml').async('text'), /&lt;hello&gt;/)
  const idx = path.join(dir, 'index.jsonl')
  for (const name of ['a.png','b.wav']) {
    fs.writeFileSync(path.join(source, name), '')
    fs.writeFileSync(path.join(source, name + '.txt'), '合成内容')
  }
  assert.equal(indexMedia(source, idx), 2)
  assert.equal([...search(idx, '合成')].length, 2)
  process.env.CLOUDLIGHT_BACKUP_PASSWORD = 'synthetic-password'
  const id = backup(source, target)
  const count = fs.readdirSync(target).length
  assert.equal(backup(source, target), id)
  assert.equal(fs.readdirSync(target).length, count)
  fs.writeFileSync(path.join(source, 'new'), 'second')
  assert.notEqual(backup(source, target), id)
  const dest = path.join(dir, 'restored')
  assert.equal(restore(target, id, dest), 5)
  assert.deepEqual(fs.readFileSync(path.join(dest, 'chat.json')), fs.readFileSync(json))
  assert.throws(() => restore(target, id, dest))
  fs.appendFileSync(path.join(target, 'snapshot-' + id), 'x')
  assert.throws(() => restore(target, id, path.join(dir, 'invalid')))
})
