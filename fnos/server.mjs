import {createServer} from 'node:http'
import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'
import {readFileSync,unlinkSync} from 'node:fs'
import {archive,InvalidArchive} from './archive.mjs'
import {deviceRegistry} from './devices.mjs'
import {mediaStore} from './media.mjs'
import {vault} from './vault.mjs'
import {ilink} from './ilink.mjs'
import {analysis,agent} from './analysis.mjs'
import {mcpService} from './mcp.mjs'

process.umask(0o077)
const dir = process.env.DATA_DIR || '/data'
const {db,ingest,chats,page} = archive(`${dir}/archive.db`)
const devices = deviceRegistry(db)
const media=mediaStore(db,dir)
const store=vault(db,dir)
const tools=analysis(db)
const bot=ilink(store,tools)
const ai=agent(store,tools)
const mcp=mcpService(store,tools)
let admin = db.prepare('SELECT * FROM admin').get()
const tokenPath = `${dir}/setup-token`
let setup = admin ? '' : readFileSync(tokenPath,'utf8').trim()
if (!admin && !/^[a-zA-Z0-9]{16,64}$/.test(setup)) throw Error('Invalid setup token')
const assets = new Map([['/','text/html'],['/app.js','text/javascript'],['/style.css','text/css']].map(([url,type]) =>
  [url,[type,readFileSync(new URL('./web'+(url==='/'?'/index.html':url),import.meta.url))]]))
const sessions = new Map()
let attempts = [], pairAttempts = [], authenticating = false, importing = false
const random = () => randomBytes(32).toString('hex')
const equal = (a,b) => Buffer.byteLength(a)===Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b))
async function body(req,max=4096) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length
    if (size>max) throw new InvalidArchive('文件过大，请按时间分段导出')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))
}
const server = createServer({requestTimeout:90000}, async (req,res) => {
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'")
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  const send = (status,value) => {
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
    res.end(JSON.stringify(typeof value==='string'?{error:value}:value))
  }
  try {
    const url = new URL(req.url,'http://localhost')
    const path = url.pathname, get = req.method==='GET'
    if (get && assets.has(path)) {
      const [type,data] = assets.get(path)
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'})
      return res.end(data)
    }
    if (get && path==='/health') return send(200,{ok:true})
    if (path==='/mcp') return await mcp.handle(req,res,send,body)
    if (req.method==='POST' && req.headers['x-cloudlight']==='1' && !req.headers.origin) {
      if (path==='/api/device/media') return await media.upload(req,()=>devices.find(req.headers.authorization),send)
      if (path==='/api/device/pair') {
        pairAttempts = pairAttempts.filter(t => Date.now()-t<60000)
        if (pairAttempts.length>=10) return send(429,'请稍后重试')
        pairAttempts.push(Date.now())
        const {code,owner}=JSON.parse(await body(req)) ?? {}
        const result=devices.redeem(code,owner)
        return result ? send(200,result) : send(403,'配对码无效、已过期或账号不符')
      }
      if (path==='/api/device/upload') {
        const auth=req.headers.authorization
        const device=devices.find(auth)
        if (!device) return send(403,'请重新配对')
        if (importing) return send(409,'已有文件正在导入')
        importing=true
        try {
          const text=await body(req,16*1024**2)
          if (!devices.find(auth)) return send(403,'设备已被撤销')
          const {added,duplicates,conflicts}=ingest(text,device.owner)
          devices.synced(device.id)
          return send(200,{added,duplicates,conflicts})
        } finally { importing=false }
      }
    }
    const mediaId=get && path.match(/^\/media\/(\d+)$/)
    if ((!mediaId && req.headers['x-cloudlight']!=='1') || (!get && (req.method!=='POST' || !req.headers.origin ||
        !['https://'+req.headers.host,'http://'+req.headers.host].includes(req.headers.origin)))) return send(403,'请从同一站点访问')
    const sid = req.headers.cookie?.match(/(?:^|; *)cl_session=([a-f0-9]{64})(?:;|$)/)?.[1]
    const loggedIn = sessions.get(sid)>Date.now()
    if (get && path==='/api/status') return send(200,{loggedIn,setup:!admin})
    if (!get && path==='/api/login') {
      attempts = attempts.filter(t => Date.now()-t<60000)
      if (authenticating || attempts.length>=8) return send(429,'请稍后重试')
      attempts.push(Date.now())
      const {password,token} = JSON.parse(await body(req)) ?? {}
      if (typeof password!=='string' || password.length>256) return send(400,'密码格式错误')
      if (!admin && (typeof token!=='string' || !equal(token,setup) || password.trim().length<12 || password===setup))
        return send(400,'检查初始化码，另设至少 12 位密码')
      if (authenticating) return send(429,'请稍后重试')
      authenticating=true
      try {
        const salt = admin?.salt ?? random()
        const hash = (await promisify(scrypt)(password,salt,64,{N:131072,maxmem:192*1024**2})).toString('hex')
        if (admin && !equal(hash,admin.hash)) return send(401,'密码错误')
        if (!admin) {
          db.prepare('INSERT INTO admin VALUES(1,?,?)').run(salt,hash)
          admin={salt,hash}; setup=''
          unlinkSync(tokenPath)
        }
        const id=random()
        sessions.delete(sid)
        if (sessions.size>=32) sessions.delete(sessions.keys().next().value)
        sessions.set(id,Date.now()+28800000)
        res.setHeader('Set-Cookie',`cl_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${req.headers.origin.startsWith('https:')?'; Secure':''}`)
        return send(200,{ok:true})
      } finally { authenticating=false }
    }
    if (!loggedIn) return send(401,'请重新登录')
    if (!get && ['/api/stats','/api/search','/api/ilink','/api/agent','/api/mcp'].includes(path)) {
      const data=JSON.parse(await body(req,8192))
      if (!data || typeof data!=='object') return send(400,'参数错误')
      if (path==='/api/stats') return send(200,tools.stats(data.id))
      if (path==='/api/search') return send(200,tools.search(data.id,data.q,50,true))
      if (path==='/api/mcp') return send(200,mcp.configure(data))
      try { return send(200,await (path==='/api/agent'?ai:bot)(data)) }
      catch(e) {
        if (e instanceof InvalidArchive) throw e
        return send(502,'服务连接失败，请检查网络和配置')
      }
    }
    if (mediaId) return await media.serve(req,res,Number(mediaId[1]),send)
    if (get && path==='/api/devices') return send(200,devices.list())
    if (!get && path==='/api/issue') {
      const {owner,name}=JSON.parse(await body(req)) ?? {}
      const result=devices.issue(owner,name)
      return result ? send(200,result) : send(400,'请填写账号 ID 和设备名')
    }
    if (!get && path==='/api/revoke') {
      const {id}=JSON.parse(await body(req)) ?? {}
      if (!Number.isSafeInteger(id)) return send(400,'设备编号错误')
      devices.revoke(id)
      return send(200,{ok:true})
    }
    if (!get && path==='/api/logout') {
      sessions.delete(sid)
      res.setHeader('Set-Cookie','cl_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
      return send(200,{ok:true})
    }
    if (!get && path==='/api/import') {
      if (importing) return send(409,'已有文件正在导入')
      importing=true
      try { return send(200,ingest(await body(req,16*1024**2))) } finally { importing=false }
    }
    if (get && path==='/api/chats') return send(200,chats.all())
    if (!get && path==='/api/messages') {
      const {id,q='',time=1e11,before=0}=JSON.parse(await body(req)) ?? {}
      if (![id,time,before].every(Number.isSafeInteger) || typeof q!=='string' || q.length>200) return send(400,'查询参数错误')
      const rows=page.all(id,time,before,q,q,q)
      return send(200,{rows:rows.slice(0,50),more:rows.length>50})
    }
    send(404,'找不到接口')
  } catch (e) {
    if (res.headersSent) return res.destroy()
    if (e instanceof InvalidArchive) return send(400,e.message)
    if (e instanceof SyntaxError || e.code==='ERR_ENCODING_INVALID_ENCODED_DATA') return send(400,'请检查 UTF-8 文件格式')
    send(500,'处理失败，请检查磁盘空间和权限')
  }
})
server.listen(8080,process.env.BIND || '127.0.0.1')
