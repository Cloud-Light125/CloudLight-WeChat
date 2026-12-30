'use strict'

// Exercise the actual installer payload. Running DPAPI under Node alone does not
// reproduce Electron's restrictions on external ArrayBuffers.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const pkg = require('../package.json')

// This function runs in the extracted Electron main process before the original
// entry point. No application services or native modules are mocked.
function instrument() {
  const { app, dialog } = require('electron')
  const fs = require('node:fs')
  const path = require('node:path')
  const assert = require('node:assert/strict')
  const { QA_ROOT: root, QA_PHASE: phase } = process.env
  const live = process.env.QA_WHISPER_DOWNLOAD === '1'
  const [operation, model] = phase.split(':')
  const matrix = ['pauseModel', 'resumeModel', 'verifyModel'].includes(operation)
  const cache = live ? path.join(root, 'download-cache') : process.env.QA_WHISPER_FIXTURE
  // Observe stderr from the real CLI. A DLL check alone cannot rule out CPU fallback.
  let cudaUsed = false
  let cliModel
  if (phase === 'gpu' || matrix) {
    const proto = require('node:child_process').ChildProcess.prototype
    const spawn = proto.spawn
    proto.spawn = function (options) {
      const status = spawn.call(this, options)
      if (path.basename(options.file) === 'whisper-cli.exe') {
        cliModel = options.args[options.args.indexOf('-m') + 1]
        let tail = ''
        this.stderr.on('data', chunk => {
          tail += chunk.toString()
          if (/using CUDA\d+ backend/i.test(tail)) cudaUsed = true
          tail = tail.slice(-128)
        })
      }
      return status
    }
  }
  const report = (message) => fs.appendFileSync(path.join(root, 'result.txt'), message + '\n')
  const fail = (error) => {
    report('FAIL ' + String(error).slice(0, 400))
    app.exit(2)
  }
  for (const name of ['home', 'appData', 'userData', 'sessionData', 'documents', 'desktop', 'temp', 'logs', 'downloads', 'crashDumps']) {
    const folder = path.join(root, name)
    fs.mkdirSync(folder, { recursive: true })
    app.setPath(name, folder)
  }
  app.commandLine.appendSwitch('proxy-server', 'http://127.0.0.1:1')
  dialog.showErrorBox = (title) => fail(title)
  process.on('unhandledRejection', fail)
  process.on('uncaughtExceptionMonitor', error => report('FAIL ' + error.message))
  app.on('render-process-gone', (_, _contents, details) => fail(details.reason))
  setTimeout(() => fail('Welcome window timeout'), matrix ? 10800000 : live ? 3600000 : 75000).unref()
  app.on('browser-window-created', (_, win) => {
    const contents = win.webContents
    const shown = new Promise(resolve => win.once('show', resolve))
    contents.once('did-finish-load', async () => {
      if (!contents.getURL().includes('#/welcome-window')) return
      try {
        assert(app.isPackaged)
        assert.equal(app.getPath('userData'), path.join(root, 'documents', 'CloudLight', 'CloudLight WeChat'))
        await shown
        const evaluate = code => contents.executeJavaScript(code, true)
        const until = async expression => {
          for (let i = 0; i < 120; i++) {
            if (await evaluate(expression)) return
            await new Promise(resolve => setTimeout(resolve, 100))
          }
          throw Error('UI timeout: ' + expression)
        }
        await until("document.body.innerText.includes('1 / 7')")
        const api = 'window.electronAPI'
        assert.equal(await evaluate(api + '.app.getVersion()'), app.getVersion())
        assert.equal(await evaluate(api + '.export.fnosStatus().then(s=>Boolean(s.origin))'), false)
        const value = '回归测试-🔒-' + 'abc'.repeat(512)
        const fresh = phase === 'fresh' || phase === 'force-fresh'
        if (fresh) {
          await evaluate(api + '.config.set("sttOnlineApiKey",' + JSON.stringify(value) + ')')
        }
        assert.equal(await evaluate(api + '.config.get("sttOnlineApiKey")'), value)
        if (!fresh) {
          assert.equal(await evaluate(api + '.config.get("emoticonKeyString")'), 'legacy-test-value')
        }
        report('PASS ' + phase + ' IPC and DPAPI readback')
        const button = name => 'Array.from(document.querySelectorAll("button")).find(b=>b.innerText.trim()===' + JSON.stringify(name) + ')'
        await until(button('下一步') + '?.disabled === false')
        await evaluate(button('下一步') + '.click()')
        await until("document.body.innerText.includes('2 / 7')")
        await evaluate(button('上一步') + '.click()')
        await until("document.body.innerText.includes('1 / 7')")
        report('PASS ' + phase + ' welcome navigation')
        if (matrix) {
          const spec = JSON.parse(process.env.QA_MODEL_SPEC)
          const folder = path.join(app.getPath('userData'), 'whisper-models')
          const file = path.join(folder, spec.filename)
          const partial = file + '.tmp'
          const pause = operation === 'pauseModel'
          const call = expression => evaluate(api + '.sttWhisper.' + expression)
          await evaluate(api + '.config.set("whisperModelType",' + JSON.stringify(model) + ')')
          assert.equal(await evaluate(api + '.config.get("whisperModelType")'), model)
          if (operation === 'verifyModel') {
            // Retest the rebuilt installer with already verified bytes, without a second 8 GB transfer.
            // Never truncate a hard link to the fixture. Use a separate invalid placeholder.
            fs.writeFileSync(file, 'incomplete', { flag: 'wx' })
            const truncated = await call('checkModel(' + JSON.stringify(model) + ')')
            assert.equal(truncated.exists, false)
            assert.match(truncated.error, /模型大小异常/)
            fs.unlinkSync(file)
            const source = path.join(cache, spec.filename)
            assert.equal(fs.statSync(source).size, spec.size)
            fs.linkSync(source, partial)
            const saved = await call('checkModel(' + JSON.stringify(model) + ')')
            assert.equal(saved.partialBytes, spec.size)
            assert.equal(saved.exists, false)
            const recovery = await evaluate(`(async () => {
              const w = window.electronAPI.sttWhisper, name = ${JSON.stringify(model)}
              const events = []
              const off = w.onDownloadProgress(p => events.push([p.modelType, p.percent]))
              w.onDownloadProgress(() => {})()
              try { return { ...await w.downloadModel(name), events } } finally { off() }
            })()`)
            assert(recovery.success, recovery.error)
            assert.deepEqual(recovery.events, [[model, 99], [model, 100]])
            assert(!fs.existsSync(partial))
            report('PASS incomplete file rejection and verified install ' + model)
          } else {
            const status = () => call('checkModel(' + JSON.stringify(model) + ')')
            assert.equal((await status()).exists, false)
            const recovery = path.join(cache, spec.filename + '.tmp')
            if (!pause && !fs.existsSync(partial)) fs.linkSync(recovery, partial)
            const offset = pause ? 0 : fs.statSync(partial).size
            const result = await evaluate(`(async () => {
              const w = window.electronAPI.sttWhisper, name = ${JSON.stringify(model)}
              let first, last, cancel
              const off = w.onDownloadProgress(p => {
                first ??= p.downloadedBytes
                last = p.downloadedBytes
                if (${pause} && last >= 1048576 && !cancel) cancel = w.cancelDownloadModel(name)
              })
              try {
                const r = await w.downloadModel(name)
                return {...r, first, last, stopped:(await cancel)?.cancelled}
              } finally { off() }
            })()`)
            assert.equal(result.first, offset, JSON.stringify(result))
            if (pause) {
              assert(result.stopped && !result.success, JSON.stringify(result))
              assert.equal((await status()).exists, false)
              const bytes = fs.statSync(partial).size
              assert(bytes > 0 && bytes < spec.size)
              fs.linkSync(partial, recovery)
              report('PASS paused ' + model + ' at ' + bytes)
              return win.close()
            }
            assert(result.success, result.error)
            assert.equal(result.last, spec.size)
            assert(!fs.existsSync(partial))
            report('PASS resumed ' + model + ' from ' + offset)
          }
          const installed = await call('checkModel(' + JSON.stringify(model) + ')')
          assert.equal(installed.exists, true)
          assert.equal(installed.sizeBytes, spec.size)
          const hash = require('node:crypto').createHash('sha256')
          for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
          assert.equal(hash.digest('hex'), spec.sha256)
          if (operation === 'resumeModel') {
            fs.linkSync(file, path.join(cache, spec.filename))
            fs.unlinkSync(path.join(cache, spec.filename + '.tmp'))
          }
          report('PASS verified ' + model + ' bytes=' + installed.sizeBytes)
          await evaluate(api + '.config.set("cachePath",' + JSON.stringify(cache) + ')')
          await evaluate(api + '.config.set("useWhisperGpu",true)')
          assert((await call('checkGPUComponents()')).installed)
          const audio = fs.readFileSync(path.join(cache, 'speech.wav')).toString('base64')
          const options = operation === 'verifyModel' ? { language: 'en' } : { modelType: model, language: 'en' }
          const r = await call(`transcribe(Uint8Array.from(atob('${audio}'), c=>c.charCodeAt(0)), ${JSON.stringify(options)})`)
          assert(r.success, r.error)
          assert.equal(path.basename(cliModel), spec.filename)
          assert(cudaUsed, 'CUDA backend missing')
          assert.match(r.transcript, /speech recognition test/i)
          assert.match(r.transcript, /beautiful day/i)
          report('PASS CUDA ' + model + ' ' + r.transcript.slice(0, 150))
          return win.close()
        }
        if (phase.startsWith('force-')) {
          const native = Object.keys(require.cache).filter(file => file.endsWith('.node'))
          assert(native.some(file => file.endsWith('dpapi.node')), 'DPAPI binding not loaded')
          assert(!native.some(file => file.endsWith('koffi.node')), 'Koffi loaded during startup')
          const code = Number(process.env.QA_EXIT_CODE)
          report('Calling app.exit(' + code + ')')
          return app.exit(code)
        }
        if (live && ['pause', 'restart', 'gpu'].includes(phase)) {
          const pause = phase === 'pause'
          for (const gpu of pause ? [false, true] : [phase === 'gpu']) {
            const label = gpu ? 'CUDA' : 'Tiny'
            const partial = gpu ? path.join(cache, 'whisper-gpu', 'b5907-cuda12.zip.tmp')
              : path.join(app.getPath('userData'), 'whisper-models', 'ggml-tiny.bin.tmp')
            const offset = pause ? 0 : fs.statSync(partial).size
            if (gpu) await evaluate(api + '.config.set("cachePath",' + JSON.stringify(cache) + ')')
            const result = await evaluate(`(async () => {
              const api = window.electronAPI.sttWhisper
              let first, last, cancel
              const off = api.${gpu ? 'onGPUDownloadProgress' : 'onDownloadProgress'}(p => {
                last = ${gpu ? 'p.overallProgress' : 'p.percent'}
                first ??= last
                if (${pause} && last > 1 && !cancel) cancel = api.${gpu ? 'cancelDownloadGPUComponents()' : 'cancelDownloadModel("tiny")'}
              })
              try {
                const r = await api.${gpu ? 'downloadGPUComponents()' : 'downloadModel("tiny")'}
                return { ...r, first, last, stopped: (await cancel)?.cancelled }
              } finally { off() }
            })()`)
            if (pause) {
              assert.equal(result.error, '下载已暂停', JSON.stringify(result))
              assert(result.stopped)
              const bytes = fs.statSync(partial).size
              assert(bytes > 0)
              assert.equal(await evaluate(gpu ? api + '.sttWhisper.checkGPUComponents().then(r=>r.installed)'
                : api + '.sttWhisper.checkModel("tiny").then(r=>r.exists)'), false)
              report('PASS paused ' + label + ' at ' + bytes)
            } else {
              assert(result.success, result.error)
              const expected = gpu ? offset / 735571214 * 90 : offset / 77691713 * 100
              assert(Math.abs(result.first - expected) < 1e-6 && result.first > 0, JSON.stringify(result))
              assert.equal(result.last, 100)
              assert(!fs.existsSync(partial))
              report('PASS resumed ' + label + ' from ' + offset)
            }
          }
        }
        if (phase === 'restart' || phase === 'gpu') {
          const runtime = path.join(process.resourcesPath, 'resources', 'whisper')
          assert(fs.existsSync(path.join(runtime, 'whisper-cli.exe')))
          assert(fs.existsSync(path.join(runtime, 'ggml-cpu-x64.dll')))
          if (process.env.QA_WHISPER_FIXTURE) {
            const fixture = process.env.QA_WHISPER_FIXTURE
            const gpu = phase === 'gpu'
            if (gpu) {
              await evaluate(api + '.config.set("cachePath",' + JSON.stringify(cache) + ')')
              assert.equal(await evaluate(api + '.config.get("cachePath")'), cache)
            }
            const status = await evaluate(api + '.sttWhisper.detectGPU()')
            assert.equal(status.available, gpu, status.info)
            if (gpu) {
              const components = await evaluate(api + '.sttWhisper.checkGPUComponents()')
              assert.equal(components.installed, true, components.reason || components.error)
            }
            const models = path.join(app.getPath('userData'), 'whisper-models')
            fs.mkdirSync(models, { recursive: true })
            if (!live) fs.copyFileSync(path.join(fixture, 'ggml-tiny.bin'), path.join(models, 'ggml-tiny.bin'))
            assert.equal(await evaluate(api + '.sttWhisper.checkModel("tiny").then(r=>r.exists)'), true)
            const audio = fs.readFileSync(path.join(fixture, 'speech.wav')).toString('base64')
            const transcribe = () => evaluate(`window.electronAPI.sttWhisper.transcribe(
              Uint8Array.from(atob('${audio}'), c => c.charCodeAt(0)), {modelType:'tiny', language:'en'})`)
            const result = await transcribe()
            assert(result.success, result.error)
            assert.match(result.transcript, /local speech recognition test/i)
            assert.match(result.transcript, /beautiful day/i)
            assert.equal(cudaUsed, gpu)
            if (gpu) {
              await evaluate(api + '.config.set("useWhisperGpu",false)')
              cudaUsed = false
              const cpu = await transcribe()
              assert(cpu.success, cpu.error)
              assert.match(cpu.transcript, /beautiful day/i)
              assert.equal(cudaUsed, false)
              report('PASS CPU override with CUDA installed')
              await evaluate(api + '.config.set("useWhisperGpu",true)')
              await evaluate(api + '.config.set("cachePath","")')
              assert.equal((await evaluate(api + '.sttWhisper.detectGPU()')).available, false)
            }
            report('PASS offline Whisper IPC transcription ' + (gpu ? 'CUDA' : 'CPU'))
          }
        }
        if (phase === 'restart') {
          const db = new (require('better-sqlite3'))(':memory:')
          try {
            db.exec('CREATE TABLE samples(x); INSERT INTO samples VALUES (42)')
            assert.equal(db.prepare('SELECT x FROM samples').get().x, 42)
          } finally { db.close() }
          const ffmpeg = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', 'ffmpeg.exe')
          const wav = require('node:child_process').execFileSync(ffmpeg, [
            '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.25', '-f', 'wav', 'pipe:1'
          ], { windowsHide: true, timeout: 15000 })
          assert(wav.length >= 8000 && wav.toString('ascii', 0, 4) === 'RIFF')
          report('PASS packaged SQLite and FFmpeg')
          const png = await require('sharp')({
            create: { width: 12, height: 8, channels: 3, background: 'red' }
          }).png().toBuffer()
          assert.equal(png.toString('ascii', 1, 4), 'PNG')
          report('PASS packaged sharp')
          contents.on('did-navigate-in-page', (_, url) => report('route ' + new URL(url).hash))
          for (const route of ['/settings', '/data-management']) {
            if (route === '/settings') contents.send('window:navigate', route)
            else await evaluate(`document.querySelector('button[aria-label="数据管理"]').click()`)
            await until("document.querySelector('main')?.innerText.trim().length > 4")
            await new Promise(resolve => setTimeout(resolve, 900))
            assert.equal(await evaluate('location.hash'), '#' + route)
            assert(await evaluate("document.querySelector('main')?.innerText.trim().length > 4"))
            report('PASS ' + route)
          }
          await evaluate(`document.querySelector('button[aria-label="导出数据"]').click()`)
          await until("location.hash === '#/' && document.body.innerText.includes('1 / 7')")
          report('PASS disconnected route guard')
        }
        if (phase !== 'quick-close') await new Promise(resolve => setTimeout(resolve, 2000))
        win.close()
      } catch (error) { fail(error) }
    })
  })
}

function run(root) {
  const name = pkg.build.productName
  const setup = path.resolve(__dirname, '../release', name + '-' + pkg.version + '-Setup.exe')
  const appDir = path.join(root, 'app')
  const exe = path.join(appDir, name + '.exe')
  execFileSync(require('7zip-bin').path7za, ['x', setup, '-o' + appDir, '-y', '-bso0'], { windowsHide: true })
  const hash = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  assert.equal(hash(exe), hash(path.join(path.dirname(setup), 'win-unpacked', name + '.exe')))
  for (const file of require('./setup-whisper-win.cjs').files) {
    assert.equal(hash(path.join(appDir, 'resources', 'resources', 'whisper', file)),
      hash(path.resolve(__dirname, '../resources/whisper', file)), file)
  }
  const entry = path.join(appDir, 'resources', 'app.asar.unpacked', pkg.main)
  const original = fs.readFileSync(entry, 'utf8')
  assert.equal(original, fs.readFileSync(path.resolve(__dirname, '../', pkg.main), 'utf8'))
  fs.writeFileSync(entry, '(' + instrument.toString() + ')();\n' + original)
  const env = {
    ...process.env, QA_ROOT: root, HOME: root, USERPROFILE: root, APPDATA: root,
    LOCALAPPDATA: root, TEMP: root, TMP: root, CIPHERTALK_CODEX_HOME: path.join(root, 'codex'),
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1'
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  const report = path.join(root, 'result.txt')
  const database = path.join(root, 'documents', 'CloudLight', name, 'ciphertalk-config.db')
  const forced = Array.from({ length: 10 }, (_, i) => 'force-' + i)
  const live = env.QA_WHISPER_DOWNLOAD === '1'
  if (live) env.HTTPS_PROXY = process.env.HTTPS_PROXY || ''
  const gpuPhases = live || env.QA_WHISPER_GPU === '1' ? ['gpu'] : []
  if (gpuPhases.length) assert(env.QA_WHISPER_FIXTURE)
  const matrix = env.QA_WHISPER_MODELS === '1'
  const phases = ['force-fresh', 'fresh', 'migration', ...(live ? ['pause'] : []), 'restart', ...gpuPhases, 'quick-close', ...forced, 'reopen']
  const specs = {}
  if (matrix) {
    assert(env.QA_WHISPER_FIXTURE && !live)
    const source = fs.readFileSync(path.join(__dirname, '../electron/services/voiceTranscribeServiceWhisper.ts'), 'utf8')
    for (const [, name, filename, size, sha256] of source.matchAll(/name: '([^']+)',\s*filename: '([^']+)',\s*size: (\d+),\s*sha256: '([a-f0-9]{64})'/g)) {
      if (name !== 'tiny') specs[name] = { filename, size: Number(size), sha256 }
    }
    assert.equal(Object.keys(specs).length, 7)
    for (const [name, spec] of Object.entries(specs)) {
      if (fs.existsSync(path.join(env.QA_WHISPER_FIXTURE, spec.filename))) phases.push('verifyModel:' + name)
      else {
        if (!fs.existsSync(path.join(env.QA_WHISPER_FIXTURE, spec.filename + '.tmp'))) phases.push('pauseModel:' + name)
        phases.push('resumeModel:' + name)
      }
    }
  }
  for (const phase of phases) {
    const [op, name] = phase.split(':')
    const downloading = op === 'pauseModel' || op === 'resumeModel'
    const expected = forced.indexOf(phase) % 2 === 1 ? 17 : 0
    fs.writeFileSync(report, '')
    const result = spawnSync(exe, ['--user-data-dir=' + path.join(root, 'userData'), '--disable-background-networking'], {
      env: { ...env, QA_PHASE: phase, QA_EXIT_CODE: String(expected), QA_MODEL_SPEC: JSON.stringify(specs[name]),
        ...(downloading ? { HTTPS_PROXY: process.env.HTTPS_PROXY || '' } : {}) }, cwd: appDir, windowsHide: true,
      timeout: name ? 10830000 : live ? 3630000 : 95000, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const output = fs.readFileSync(report, 'utf8')
    process.stdout.write(output)
    if (result.error) throw result.error
    if (result.status !== expected) console.error(result.stderr.slice(-1200))
    assert.equal(result.status, expected, phase + ' exit ' + result.status)
    if (name) assert(output.includes(op === 'pauseModel' ? 'PASS paused ' + name : 'PASS CUDA ' + name))
    if (phase.startsWith('force-')) assert(output.includes('Calling app.exit(' + expected + ')'))
    assert(output.includes('PASS ' + phase + ' welcome navigation') && !output.includes('FAIL'))
    if (phase === 'restart' && env.QA_WHISPER_FIXTURE) assert(output.includes('PASS offline Whisper IPC transcription'))
    if (phase === 'gpu') assert(output.includes('PASS offline Whisper IPC transcription CUDA'))
    const db = new DatabaseSync(database)
    try {
      const read = db.prepare('SELECT value FROM config WHERE key=?')
      const fresh = phase === 'fresh' || phase === 'force-fresh'
      for (const key of ['mcpProxyToken', 'sttOnlineApiKey', ...(fresh ? [] : ['emoticonKeyString'])]) {
        assert(JSON.parse(read.get(key).value).dpapiV1, key + ' not protected')
      }
      if (phase === 'fresh') {
        db.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run('emoticonKeyString', JSON.stringify('legacy-test-value'))
      }
      if (phase === 'migration') {
        // Synthetic returning-user fixture, confined to the throwaway test profile.
        db.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run('agreementVersion', '2')
      }
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    } finally { db.close() }
  }
}

assert.equal(process.platform, 'win32')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudlight-startup-test-'))
try {
  run(root)
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
