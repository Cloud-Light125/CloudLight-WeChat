import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes,createHash} from 'node:crypto'
import {ilink} from './ilink.mjs'
import {agent} from './analysis.mjs'
import {DatabaseSync} from 'node:sqlite'
import {writeFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as wait} from 'node:timers/promises'
const origin='http://127.0.0.1:8080'
const fnosDir=fileURLToPath(new URL('.',import.meta.url))
const createdTemp=!process.env.DATA_DIR && !existsSync('/data')
const dataDir=process.env.DATA_DIR || (createdTemp ? mkdtempSync(join(tmpdir(),'fnos-test-')) : '/data')
const token=randomBytes(16).toString('hex'),password=randomBytes(16).toString('hex')
writeFileSync(join(dataDir,'setup-token'),token,{flag:'wx'})
// Existing 0.2 archive without FTS, device secrets or attachments.
assert(!existsSync(join(dataDir,'archive.db')))
const legacy=new DatabaseSync(join(dataDir,'archive.db'))
legacy.exec(`CREATE TABLE chats(id INTEGER PRIMARY KEY,owner TEXT,peer TEXT,name TEXT,UNIQUE(owner,peer));
  CREATE TABLE messages(id INTEGER PRIMARY KEY,chat INTEGER REFERENCES chats(id),identity TEXT,time INTEGER,
    sender TEXT,nickname TEXT,body TEXT,original TEXT,UNIQUE(chat,identity));
  INSERT INTO chats VALUES(1,'legacy','p','旧会话');
  INSERT INTO messages VALUES(1,1,'legacy',1,'p','旧昵称','升级前消息','{}');`)
legacy.close()
let child,cookie=''
async function start() {
  child=spawn(process.execPath,['server.mjs'],{cwd:fnosDir,env:{...process.env,DATA_DIR:dataDir},stdio:'inherit'})
  for(let i=0;i<240;i++) {
    if (child.exitCode!==null) break
    if(await fetch(origin+'/health').then(r=>r.ok).catch(()=>false)) return
    await wait(100)
  }
  throw Error('Service startup failed')
}
async function call(path,data,status=200,source=origin) {
  const r=await fetch(origin+'/api/'+path,{method:data?'POST':'GET',headers:{origin:source,cookie,'X-CloudLight':'1'},
    body:!data?undefined:typeof data==='string'?data:JSON.stringify(data)})
  const result=await r.json()
  assert.equal(r.status,status,`${path} ${r.status} ${result.error}`)
  if (r.headers.has('set-cookie')) cookie=r.headers.get('set-cookie').split(';')[0]
  return result
}
async function device(path,data,status,secret='') {
  const r=await fetch(origin+'/api/'+path,{method:data?'POST':'GET',
    headers:{'X-CloudLight':'1',Authorization:'Bearer '+secret,'Content-Type':'application/json'},
    body:JSON.stringify(data)})
  assert.equal(r.status,status,path)
  return r.json()
}
try {
  await start()
  await call('chats',null,401)
  await call('login',{token,password},403,'https://other.example')
  await call('login',{token:'bad',password},400)
  await call('login',{token,password})
  assert.equal((await call('search',{id:1,q:'升级前'}))[0].body,'升级前消息')
  assert(!existsSync(join(dataDir,'setup-token')))
  const meta={ownerId:'owner',sessionId:'peer',name:'测试',platform:'wechat',type:'private'}
  const messages=Array.from({length:52},(_,i)=>({timestamp:1700000000,sender:'peer',accountName:'甲',type:0,content:`测试${i}`,platformMessageId:`9007199254740993${i}`}))
  const header={chatlab:{version:'0.0.2'},meta}
  const {code}=await call('issue',{owner:'owner',name:'测试设备'})
  await device('device/pair',{owner:'other',code},403)
  const {token:secret}=await device('device/pair',{owner:'owner',code},200)
  await device('device/pair',{owner:'owner',code},403)
  await device('chats',undefined,401,secret)
  const batch={...header,meta:{...meta,sessionId:'paired'},messages:messages.slice(0,2)}
  await device('device/upload',{...batch,meta:{...meta,ownerId:'other'}},400,secret)
  assert.equal((await device('device/upload',batch,200,secret)).added,2)
  assert.equal((await device('device/upload',batch,200,secret)).duplicates,2)
  const {id,added}=await call('import',{...header,messages})
  assert.equal(added,52)
  const bytes=Buffer.from('synthetic audio')
  const hash=createHash('sha256').update(bytes).digest('hex')
  const sendFile=async digest=>fetch(origin+'/api/device/media',{method:'POST',body:bytes,headers:{
    'X-CloudLight':'1',Authorization:'Bearer '+secret,'X-Content-SHA256':digest}})
  assert.equal((await sendFile('0'.repeat(64))).status,400)
  for (let i=0;i<2;i++) assert.equal((await sendFile(hash)).status,200)
  const attachment={name:'合成.wav',hash}
  const lastMessage={...messages.at(-1),attachment}
  await device('device/upload',{...header,messages:[lastMessage]},200,secret)
  const [row]=(await call('messages',{id})).rows
  assert.equal(row.attachment,attachment.name)
  const url=origin+'/media/'+row.id
  assert.equal((await fetch(url)).status,401)
  const partial=await fetch(url,{headers:{cookie,range:'bytes=1-4'}})
  assert.equal(partial.status,206)
  assert.equal(await partial.text(),'ynth')
  assert.equal((await fetch(url,{headers:{cookie,range:'bytes=80-'}})).status,416)
  assert.equal((await call('stats',{id})).files,1)
  const lines=[{_type:'header',...header},{_type:'member'},...messages.map(m=>({_type:'message',...m}))]
  assert.equal((await call('import',lines.map(x=>JSON.stringify(x)).join('\n'))).duplicates,52)
  await call('import',{...header,messages:[{...messages[0],platformMessageId:'extra'},{}]},400)
  assert.equal((await call('chats')).find(c=>c.id===id).total,52)
  assert.equal((await call('import',{...header,messages:[{...messages[0],content:'修改'}]})).conflicts,1)
  assert.equal((await call('import',{...header,meta:{...meta,ownerId:'other'},messages:messages.slice(0,1)})).added,1)
  assert.equal((await call('search',{id,q:'测试0'})).length,2)
  assert.equal((await call('search',{id,q:'测试'})).length,50)
  const {token:mcpKey}=await call('mcp',{id,action:'issue'})
  const rpc=async (method,params={})=>fetch(origin+'/mcp',{method:'POST',
    headers:{Authorization:'Bearer '+mcpKey,Accept:'application/json, text/event-stream','Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  const list=await (await rpc('tools/list')).json()
  assert.equal(list.result.tools.length,2)
  const response=await (await rpc('tools/call',{name:'chat_search',arguments:{query:'测试0'}})).json()
  assert.equal(JSON.parse(response.result.content[0].text).length,1)
  await call('mcp',{action:'revoke'})
  assert.equal((await rpc('tools/list')).status,401)
  console.log('PASS',process.arch,'legacy migration, media digest, authorization, range, FTS, stats and MCP scope')
  await mockServices(id)
  const first=await call('messages',{id})
  assert.equal(first.rows.length,50)
  const last=first.rows.at(-1)
  assert.equal((await call('messages',{id,time:last.time,before:last.id})).rows.length,2)
  child.kill(); await once(child,'exit'); await start()
  await call('chats',null,401)
  await call('login',{password:token},401)
  await call('login',{password})
  const [paired]=await call('devices')
  assert(paired.lastSync && !paired.hash)
  batch.messages.push(messages[2])
  assert.equal((await device('device/upload',batch,200,secret)).added,1)
  await call('revoke',{id:paired.id})
  await device('device/upload',batch,403,secret)
  assert.equal((await call('chats')).find(c=>c.peer==='paired').total,3)
  console.log('PASS device pairing, write scope, replay, restart, incremental sync and revocation')
  assert.equal((await call('messages',{id,q:'测试0'})).rows.length,1)
  await call('logout',{})
  await call('chats',null,401)
  console.log('PASS auth, JSON/JSONL, rollback, conflict, accounts, pagination, restart, search, logout')
} finally {
  child?.kill()
  if (child && child.exitCode === null) await once(child,'exit').catch(()=>{})
  if (createdTemp) rmSync(dataDir,{recursive:true,force:true})
}

async function mockServices(id) {
  const store=new Map(), replies=[]
  const tools={stats:()=>({name:'测试'}),search:(scope,q)=>{
    assert.equal(scope,id);assert.equal(q,'测试');return [{nickname:'甲',body:'预期内容'}]
  }}
  const bot=ilink(store,tools,{
    ILINK_BASE_URL:'https://ilinkai.weixin.qq.com',
    fetchQrcode:async()=>({qrcode:'qr',qrcodeContent:'test'}),
    fetchQrcodeStatus:async()=>({status:'confirmed',ilink_user_id:'alice',bot_token:'test'}),
    notifyStart:async()=>{},notifyStop:async()=>{},
    getUpdates:async()=>({msgs:['stranger','alice'].map(from_user_id=>({message_type:1,context_token:'ctx',from_user_id}))}),
    extractText:()=> '搜索 测试',sendText:async (_,who,text)=>replies.push([who,text])
  })
  assert((await bot({action:'qr',id})).qr.startsWith('data:image/png'))
  assert((await bot({action:'poll'})).ready)
  assert(!store.get('ilink'))
  await assert.rejects(bot({action:'confirm',id,user:'stranger'}))
  await bot({action:'confirm',id,user:'alice'})
  await wait(30)
  await bot({action:'disconnect'})
  assert.deepEqual(replies,[['alice','甲 · 预期内容']])
  let count=0
  const ai=agent(store,tools,async (_,options)=>{
    if (count) assert(options.body.includes('预期内容'))
    return Response.json({choices:[{message:{content:count++?'答复':'测试'}}]})
  })
  await ai({action:'configure',endpoint:'https://example.invalid/chat/completions',model:'mock',key:''})
  const endpoint='https://example.invalid/chat/completions'
  await assert.rejects(ai({id,action:'ask',question:'检索',endpoint:'https://changed.invalid'}))
  assert.equal((await ai({id,action:'ask',question:'检索',endpoint})).answer,'答复')
  console.log('PASS simulated iLink QR, sender filter, reply and agent retrieval')
}
