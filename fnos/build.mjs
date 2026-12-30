import {execFileSync} from 'node:child_process'
import {cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import sharp from 'sharp'
import {buildSync} from 'esbuild'

const tool=realpathSync(process.argv[2])
process.chdir(import.meta.dirname)
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
if (sha(tool)!=='1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e') throw Error('Expected fnpack 1.3.3 linux-amd64')
const docker=(...args)=>execFileSync('docker',args,{stdio:'inherit'})
const version=readFileSync('package/manifest','utf8').match(/^version=([\d.]+)/m)[1]
const arch=process.argv[3]||'amd64'
if (!['amd64','arm64'].includes(arch)) throw Error('Choose amd64 or arm64')
const platform=arch==='arm64'?'arm':'x86'
const baseImage='cloudlight-wechat:'+version
const image=baseImage+(arch==='arm64'?'-arm64':'')
if (!readFileSync('package/app/docker/docker-compose.yaml','utf8').includes('image: '+baseImage)) throw Error('Image version mismatch')
buildSync({absWorkingDir:import.meta.dirname,entryPoints:['vendor.ts'],outfile:'vendor.cjs',bundle:true,platform:'node',target:'node22',format:'cjs'})
const stage=mkdtempSync(join(tmpdir(),'cloudlight-wechat-'))
try {
  cpSync('package',stage,{recursive:true})
  for (const [name,from,to] of [['manifest','platform=x86','platform='+platform],['app/docker/docker-compose.yaml',baseImage,image]]) {
    const file=join(stage,name)
    writeFileSync(file,readFileSync(file,'utf8').replace(from,to))
  }
  for (const name of readdirSync(stage,{recursive:true,withFileTypes:true})) {
    if (!name.isFile()) continue
    const path=join(name.parentPath,name.name)
    writeFileSync(path,readFileSync(path,'utf8').replaceAll('\r\n','\n'))
  }
  for (const cmd of ['install_init','upgrade_init','uninstall_init','uninstall_callback','config_init','config_callback']) {
    writeFileSync(join(stage,'cmd',cmd),'#!/bin/bash\nexit 0\n',{flag:'wx'})
  }
  mkdirSync(join(stage,'app/ui/images'),{recursive:true})
  for (const size of [64,256]) {
    const icon=await sharp('../icon.png').resize(size,size).png().toBuffer()
    writeFileSync(join(stage,size===64?'ICON.PNG':'ICON_256.PNG'),icon)
    writeFileSync(join(stage,`app/ui/images/icon_${size}.png`),icon)
  }
  docker('build','--platform','linux/'+arch,'--build-arg','BASE='+(process.env.FNOS_BASE||'node:22-bookworm-slim'),'--provenance=false','--network','none','-t',image,'.')
  docker('run','--rm','--network','none','--platform','linux/'+arch,'--read-only','--cap-drop','ALL',
    '--tmpfs','/data:uid=1000,gid=1000,mode=0700','--mount',`type=bind,source=${realpathSync('test.mjs')},target=/app/test.mjs,readonly`,image,'node','test.mjs')
  docker('image','save','-o',join(stage,'app/image.tar'),image)
  mkdirSync('dist',{recursive:true})
  const name=`cloudlight.wechat-${version}-${arch==='arm64'?arch:platform}.fpk`
  docker('run','--rm','--network','none','--mount',`type=bind,source=${tool},target=/fnpack,readonly`,
    '--mount',`type=bind,source=${stage},target=/src,readonly`,'--mount',`type=bind,source=${realpathSync('dist')},target=/out`,
    'node:22-bookworm-slim','bash','-ec',`mkdir /pkg; cd /pkg; cp -r /src/. .; chmod +x cmd/* app/configure.sh
      for script in cmd/* app/configure.sh; do bash -n "$script"; done
      /fnpack build --nosign; cp ./*.fpk /out/${name}`)
  writeFileSync(`dist/${name}.sha256`,`${sha('dist/'+name)}  ${name}\n`)
} finally { rmSync(stage,{recursive:true,force:true}) }
