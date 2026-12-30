import {setTimeout as wait} from 'node:timers/promises'
import vendor from './vendor.cjs'
import {InvalidArchive} from './archive.mjs'

export function ilink(store,tools,wx=vendor.wx) {
  let active=store.get('ilink'), pending, controller, state='未连接'
  async function loop(current,signal) {
    const {session,id}=current
    let delay=1000
    state='正在连接'
    try { await wx.notifyStart(session) } catch {}
    while (!signal.aborted) {
      try {
        const update=await wx.getUpdates(session,current.buf,signal)
        if (signal.aborted) break
        if (update.ret || update.errcode) throw Error(String(update.errcode || update.ret))
        state='已连接'
        for (const m of update.msgs || []) {
          if (signal.aborted || m.message_type!==1 || m.from_user_id!==session.userId || !m.context_token) continue
          const text=wx.extractText(m).trim()
          let reply='发送「搜索 关键词」或「统计」查询已授权会话。'
          if (text==='统计') {
            const s=tools.stats(id)
            reply=s.name+' · '+s.total+' 条消息，'+s.people+' 位发送人，'+s.files+' 个附件'
          } else if (/^搜索\s+\S/.test(text)) {
            const rows=tools.search(id,text.slice(2).trim().slice(0,100),5)
            reply=rows.map(r=>r.nickname.slice(0,30)+' · '+r.body.slice(0,180)).join('\n')||'没有匹配记录'
          }
          if (!signal.aborted) await wx.sendText(session,session.userId,reply,m.context_token)
        }
        if (signal.aborted) break
        if (update.get_updates_buf && update.get_updates_buf!==current.buf) {
          current.buf=update.get_updates_buf
          store.set('ilink',current)
        }
        delay=1000
        await wait(500,undefined,{signal})
      } catch(e) {
        if (signal.aborted) break
        if (wx.isSessionExpiredError(e)) {
          state='已过期，请解除后重新扫码'
          return
        }
        state='网络异常，正在重试'
        await wait(delay,undefined,{signal}).catch(()=>{})
        delay=Math.min(60000,delay*2)
      }
    }
  }
  function start() {
    controller=new AbortController()
    void loop(active,controller.signal)
  }
  if (active) start()
  return async ({action,id,user})=>{
    if (action==='disconnect') {
      const old=active
      controller?.abort()
      pending=active=undefined
      store.set('ilink',null)
      state='未连接'
      if (old) void wx.notifyStop(old.session).catch(()=>{})
    }
    if (pending && pending.expires<=Date.now()) { pending=undefined; state='二维码已过期' }
    if (action==='qr' && !active) {
      tools.stats(id)
      const item={id,expires:Date.now()+120000}
      pending=item
      const qr=await wx.fetchQrcode()
      if (pending!==item) throw new InvalidArchive('请重新扫码')
      item.code=qr.qrcode
      state='等待扫码'
      return {state,qr:await vendor.QRCode.toDataURL(qr.qrcodeContent,{width:240})}
    }
    if (action==='poll' && pending?.code && !pending.session) {
      const item=pending
      const r=await wx.fetchQrcodeStatus(item.code)
      if (pending!==item || item.expires<=Date.now()) return {state:'请重新扫码'}
      if (r.status==='expired') { pending=undefined; state='二维码已过期' }
      if (r.status==='scaned') state='已扫码，等待手机确认'
      if (r.status==='confirmed') {
        const url=new URL(r.baseurl || wx.ILINK_BASE_URL)
        if (!r.bot_token || !r.ilink_user_id || url.protocol!=='https:' ||
            !(url.hostname==='ilinkai.weixin.qq.com' || url.hostname.endsWith('.ilinkai.weixin.qq.com')))
          throw new InvalidArchive('无法验证绑定身份或服务地址')
        item.session={userId:r.ilink_user_id,botId:r.ilink_bot_id,baseUrl:url.origin,token:r.bot_token}
        state='请核对绑定身份并确认授权'
      }
    }
    if (action==='confirm') {
      if (!pending?.session || pending.id!==id || pending.session.userId!==user)
        throw new InvalidArchive('扫码身份或会话已变化，请重新核对')
      active={session:pending.session,id,buf:''}
      pending=undefined
      store.set('ilink',active)
      start()
    }
    const item=active || pending
    return {state,connected:!!active,ready:!!pending?.session,user:item?.session?.userId,
      name:item && tools.stats(item.id).name}
  }
}
