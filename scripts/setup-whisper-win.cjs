'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const os = require('node:os')

const url = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip'
const digest = 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'
const files = [
  'whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll',
  ...['x64', 'sse42', 'sandybridge', 'haswell', 'skylakex', 'cannonlake', 'cascadelake', 'icelake', 'alderlake']
    .map(cpu => 'ggml-cpu-' + cpu + '.dll'),
]
const destination = path.resolve(__dirname, '../resources/whisper')

function verify(dir) {
  for (const file of files) {
    if (!fs.statSync(path.join(dir, file)).size) throw Error('Empty Whisper runtime file: ' + file)
  }
  execFileSync(path.join(dir, 'whisper-cli.exe'), ['--help'], { cwd: dir, stdio: "pipe", windowsHide: true, timeout: 15000 })
  console.log('Whisper x64 CPU runtime verified:', dir)
}

function setup(archive) {
  if (!archive && files.every(file => fs.existsSync(path.join(destination, file)))) return verify(destination)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudlight-whisper-build-'))
  try {
    if (!archive) {
      archive = path.join(tmp, 'whisper.zip')
      execFileSync('curl.exe', ['-fsSL', '--max-time', '180', '-o', archive, url], { windowsHide: true })
    }
    if (createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !== digest) {
      throw Error('Whisper archive SHA256 mismatch')
    }
    execFileSync(require('7zip-bin').path7za, ['e', archive, '-o' + tmp, ...files.map(file => 'Release/' + file)], { windowsHide: true })
    verify(tmp)
    fs.mkdirSync(destination, { recursive: true })
    for (const file of files) fs.copyFileSync(path.join(tmp, file), path.join(destination, file))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (require.main === module) setup(process.argv[2])
module.exports = { files, verify }
