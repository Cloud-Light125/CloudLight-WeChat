'use strict'
require('./register-test-ts.cjs')
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { EventEmitter } = require('node:events')
const { createHash } = require('node:crypto')
const { downloadWhisperAsset } = require('../electron/services/whisperDownload.ts')

test('Whisper partial files survive transport errors and only verified data is accepted', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cloudlight-whisper-unit-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'model.tmp')
  const asset = { url: 'https://example.invalid/model', size: 6,
    sha256: createHash('sha256').update('abcdef').digest('hex') }
  let response
  t.mock.method(require('node:https'), 'get', (_, options, receive) => {
    const req = new EventEmitter()
    req.setTimeout = () => {}
    assert.equal(options.headers.Range, 'bytes=3-')
    const [statusCode, body, range] = response
    const stream = Readable.from([Buffer.from(body)])
    queueMicrotask(() => receive(Object.assign(stream, { statusCode, headers: { 'content-range': range } })))
    return req
  })
  function run(...args) {
    fs.writeFileSync(file, 'abc')
    response = args
    return downloadWhisperAsset(asset, file, new AbortController().signal, () => {})
  }
  for (const args of [[403, ''], [416, ''], [206, 'def', 'bytes 2-4/6'], [206, 'def', 'bytes 3-5/8']]) {
    await assert.rejects(run(...args))
    assert.equal(fs.readFileSync(file, 'utf8'), 'abc')
  }
  await assert.rejects(run(206, 'de', 'bytes 3-5/6'), /下载中断/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcde')
  await assert.rejects(run(206, 'xxx', 'bytes 3-5/6'), /SHA256/)
  assert(!fs.existsSync(file))
  await run(206, 'def', 'bytes 3-5/6')
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcdef')
  await run(200, 'abcdef')
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcdef')
})

test('a truncated range above 2 GiB retries in smaller pieces, committing only contiguous bytes', async t => {
  const offset = 2 ** 31 + 123
  const mib = 1024 ** 2
  const total = offset + 2 * mib
  const file = 'synthetic-large-model.tmp'
  const requested = []
  const written = []
  const controller = new AbortController()
  const exists = fs.existsSync
  const stat = fs.statSync
  t.mock.method(fs, 'existsSync', name => name === file || exists(name))
  t.mock.method(fs, 'statSync', (name, ...args) => name === file
    ? { size: written.length ? total : offset } : stat(name, ...args))
  t.mock.method(require('node:fs/promises'), 'appendFile', async (name, bytes) => {
    assert.equal(name, file)
    written.push(bytes)
  })
  t.mock.method(require('node:https'), 'get', (_, options, receive) => {
    const req = new EventEmitter()
    req.setTimeout = () => {}
    const range = options.headers.Range.slice(6)
    requested.push(range)
    const body = requested.length === 1 ? Buffer.from('truncated') : Buffer.alloc(mib, requested.length)
    const stream = Readable.from([body])
    queueMicrotask(() => receive(Object.assign(stream, {
      statusCode: 206, headers: { 'content-range': 'bytes ' + range + '/' + total }
    })))
    return req
  })
  // Stop at the commit boundary so the simulated prefix never needs to exist on disk.
  const asset = { url: 'https://example.invalid/large', size: total }
  const done = new Error('commit observed')
  await assert.rejects(downloadWhisperAsset(asset, file, controller.signal, n => {
    if (n === total) throw done
  }), done)
  assert.deepEqual(requested, [
    offset + '-' + (total - 1), offset + '-' + (offset + mib - 1), (offset + mib) + '-' + (total - 1)
  ])
  assert.equal(written.length, 1)
  assert(written[0].equals(Buffer.concat([Buffer.alloc(mib, 2), Buffer.alloc(mib, 3)])))
})
