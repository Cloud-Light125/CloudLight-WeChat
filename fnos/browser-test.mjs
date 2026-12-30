// Run from repository root with playwright-core available and a local Edge browser.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import ts from 'typescript'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8'}).trim()
const token = randomBytes(16).toString('hex')
const temp = mkdtempSync(join(tmpdir(),'fnos-browser-check-'))
let browser, container
try {
  container = docker('run','--rm','-d','-p','127.0.0.1::8080','--read-only','--cap-drop','ALL',
    '--tmpfs','/data:uid=1000,gid=1000,mode=0700','cloudlight-wechat:0.6.0',
    'sh','-c','while [ ! -s /data/setup-token ]; do sleep .1; done; exec node server.mjs')
  execFileSync('docker',['exec','-i',container,'sh','-c','cat > /data/setup-token'],{input:token})
  const origin = 'http://' + docker('port',container,'8080/tcp')
  browser = await chromium.launch({ channel:'msedge', headless:true })
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  for (let i=0;i<40;i++) {
    if (await fetch(origin+'/health').then(r=>r.ok).catch(()=>false)) break
    await wait(100)
  }
  await page.goto(origin)
  await page.fill('[name=token]',token)
  await page.fill('[name=password]',randomBytes(16).toString('hex'))
  await page.click('#login button')
  await page.click('#devices')
  await page.fill('[name=owner]','owner')
  await page.fill('[name=name]','Desktop')
  await page.click('#issue button')
  const code=await page.innerText('#code strong')
  await page.click('#close')

  // Exercise the actual desktop handler with synthetic worker output, no Electron user profile.
  const handlers={}, calls=[]
  const now=Math.floor(Date.now()/1000)
  const messages=[{sender:'peer',type:0,timestamp:now-100,content:'归档内容',platformMessageId:'1'}]
  const mock={
    electron:{ app:{getPath:()=>temp}, dialog:{showMessageBox:async()=>({response:1})},
      safeStorage:{isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>'test',
        encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()} },
    './trustedHandler':{handleTrusted:(name,fn)=>{handlers[name]=fn}},
    '../../services/exportProcessService':{exportProcessService:{
      async exportSession(_,id,file,{dateRange,fnosMedia}) {
        calls.push(dateRange)
        const meta={ownerId:'owner',sessionId:id,name:'模拟会话',type:'private',platform:'wechat'}
        if (calls.length===1) writeFileSync(file,Buffer.alloc(16*1024**2+1))
        else {
          const rows=messages.filter(m=>m.timestamp>=dateRange.start && m.timestamp<=dateRange.end)
          if (!rows.length) return {success:false,error:'没有消息可导出'}
          if (fnosMedia) {
            mkdirSync(join(dirname(file),'images'))
            writeFileSync(join(dirname(file),'images','sample.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'))
            rows[0].fnosFile='images/sample.png'
          }
          writeFileSync(file,JSON.stringify({meta,chatlab:{version:'0.0.2'},messages:rows}))
        }
        return {success:true}
      }
    }}
  }
  const js=ts.transpileModule(readFileSync('electron/main/ipc/fnosHandlers.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}
  }).outputText
  const mod={}
  const require=createRequire(import.meta.url)
  new Function('exports','require',js)(mod,id=>mock[id]??require(id))
  mod.registerFnosHandlers({getConfigService:()=>({get:()=>'owner'})})
  const sync=pair=>handlers['fnos:sync'](null,['peer'],origin,pair,false)
  assert.match(await sync(code),/新增 1 条/)
  assert.equal(calls.length,3)
  messages.push({...messages[0],content:'增量记录',platformMessageId:'2'})
  assert.match(await sync(''),/新增 1 条/)
  assert.equal(calls.at(-1).start,calls[0].end-86400)
  assert.match(await handlers['fnos:sync'](null,['peer'],origin,'',false,true),/上传附件 1 个/)
  await page.reload()
  await page.waitForSelector('article')
  assert.equal(await page.locator('article').count(),2)
  await page.waitForFunction(()=>document.querySelector('article img')?.naturalWidth===1)
  await page.click('#tools')
  await page.waitForSelector('#report progress')
  assert.match(await page.innerText('#report h3'),/1 个附件/)
  await page.click('[data-tab=bridge]')
  await page.click('#issueMcp')
  await page.waitForFunction(()=>document.querySelector('#secret').textContent.includes('Bearer'))
  await page.click('#revokeMcp')
  await page.click('[data-tab=find]')
  await page.fill('#lookup input','增量记录')
  await page.click('#lookup button')
  await page.waitForSelector('#results button')
  await page.click('#done')
  await page.setViewportSize({width:390,height:844})
  await page.fill('#search input','增量')
  await page.click('#search button')
  await page.waitForFunction(()=>document.querySelectorAll('article').length===1)
  assert.equal(await page.innerText('article p'),'增量记录')
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.click('#devices')
  page.once('dialog',d=>d.accept())
  await page.click('#paired button')
  await page.waitForFunction(()=>!document.querySelector('#paired button'))
  await assert.rejects(sync(''),/授权无效/)
  assert.deepEqual(errors,[])
  console.log('PASS Edge setup, device pairing, desktop IPC, batch split, checkpoint, image, stats, MCP, FTS, mobile search, revoke')
} finally {
  await browser?.close()
  if (container) docker('stop','-t','1',container)
  rmSync(temp,{recursive:true,force:true})
}
