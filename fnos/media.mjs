import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,createReadStream} from 'node:fs'
import {open,unlink,link,stat} from 'node:fs/promises'
import {extname} from 'node:path'
import {InvalidArchive} from './archive.mjs'

const types=new Map(Object.entries({
  '.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp',
  '.mp4':'video/mp4','.webm':'video/webm','.mov':'video/quicktime',
  '.wav':'audio/wav','.mp3':'audio/mpeg','.m4a':'audio/mp4','.ogg':'audio/ogg'
}))
export function mediaStore(db,dir) {
  const root=dir+'/media'
  mkdirSync(root,{recursive:true})
  const register=db.prepare('INSERT OR IGNORE INTO objects(owner,hash) VALUES(?,?)')
  const file=db.prepare('SELECT hash,name FROM attachments WHERE message=?')
  let active=0
  async function upload(req,authorize,send) {
    const hash=req.headers['x-content-sha256']
    const size=Number(req.headers['content-length'])
    if (!authorize()) return send(403,'请重新配对')
    if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(size) || size<1 || size>1024**3) return send(400,'附件上限为 1 GiB')
    if (active>=2) return send(429,'上传繁忙')
    const tmp=root+'/'+randomUUID()+'.part'
    active++
    try {
      const output=await open(tmp,'wx')
      const digest=createHash('sha256')
      let received=0
      try {
        for await (const chunk of req) {
          digest.update(chunk)
          received+=chunk.length
          await output.writeFile(chunk)
        }
        await output.sync()
      } finally { await output.close() }
      if (received!==size || digest.digest('hex')!==hash) throw new InvalidArchive('附件校验失败')
      const device=authorize()
      if (!device) return send(403,'设备已撤销')
      try { await link(tmp,root+'/'+hash) } catch(e) { if(e.code!=='EEXIST') throw e }
      register.run(device.owner,hash)
      send(200,{hash})
    } finally {
      active--
      await unlink(tmp).catch(()=>{})
    }
  }
  async function serve(req,res,id,send) {
    const entry=file.get(id)
    if (!entry) return send(404,'没有附件')
    const path=root+'/'+entry.hash
    const {size}=await stat(path)
    const mime=types.get(extname(entry.name).toLowerCase())
    const range=req.headers.range
    let start=0,end=size-1
    if (range) {
      const match=/^bytes=(\d*)-(\d*)$/.exec(range)
      if (match?.[1]) {
        start=Number(match[1])
        if (match[2]) end=Math.min(end,Number(match[2]))
      } else start=match?.[2]?Math.max(0,size-Number(match[2])):size
      if (start>end) {
        res.setHeader('Content-Range','bytes */'+size)
        return send(416,'分段范围错误')
      }
      res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`)
    }
    res.writeHead(range?206:200,{
      'Accept-Ranges':'bytes','Content-Length':end-start+1,
      'Content-Type':mime||'application/octet-stream',
      'Content-Disposition':(mime?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(entry.name).replaceAll("'","%27"),
      'Cross-Origin-Resource-Policy':'same-origin'
    })
    const stream=createReadStream(path,{start,end})
    res.on('close',()=>stream.destroy())
    stream.on('error',()=>res.destroy()).pipe(res)
  }
  return {upload,serve}
}
