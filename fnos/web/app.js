const $ = selector => document.querySelector(selector)
const login=$('#login'), account=$('select'), feed=$('#feed'), status=$('output'), search=$('#search'), more=$('#more')
let chats=[], current, cursor, query='', revision=0
function element(tag,text) {
  const node=document.createElement(tag)
  node.textContent=text
  return node
}
async function api(path,data) {
  const response=await fetch('/api/'+path,{method:data?'POST':'GET',headers:{'X-CloudLight':'1'},
    body:data instanceof File?data:JSON.stringify(data)})
  if (response.status===401 && path!=='login') location.reload()
  const result=await response.json()
  if (!response.ok) throw Error(result.error)
  return result
}
function report(e) { status.textContent=e.message }
const dialog=$('dialog'), code=$('#code')
let expiry
async function loadDevices() {
  const devices=await api('devices')
  $('#paired').replaceChildren(...devices.map(device=>{
    const row=element('header','')
    const info=element('div',device.name)
    const last=device.lastSync ? new Date(device.lastSync).toLocaleString('zh-CN') : '尚未同步'
    info.append(element('small',device.owner+' · '+last))
    const revoke=element('button','撤销')
    revoke.className='quiet'
    revoke.onclick=async ()=>{
      if (!confirm('停止该设备上传？已归档的聊天记录会保留。')) return
      try { await api('revoke',{id:device.id}); await loadDevices() }
      catch (e) { code.textContent=e.message }
    }
    row.append(info,revoke)
    return row
  }))
}
$('#devices').onclick=()=>{
  dialog.showModal()
  $('#issue').elements.owner.value=account.value
  loadDevices().catch(e=>{code.textContent=e.message})
}
$('#close').onclick=()=>dialog.close()
dialog.onclose=()=>{
  code.replaceChildren()
  clearTimeout(expiry)
  refresh(current?.id).catch(report)
}
$('#issue').onsubmit=async e=>{
  e.preventDefault()
  try {
    const result=await api('issue',Object.fromEntries(new FormData(e.target)))
    if (!dialog.open) return
    code.replaceChildren(element('small','两分钟内使用一次，生成新码会作废旧码'),element('strong',result.code))
    clearTimeout(expiry)
    expiry=setTimeout(()=>code.replaceChildren(),120000)
  } catch (err) { code.textContent=err.message }
}
async function messages(reset) {
  const request=++revision
  if (reset) {
    feed.replaceChildren()
    cursor={}
    query=$('#search input').value.trim()
  }
  more.hidden=true
  const {rows,more:next}=await api('messages',{id:current.id,q:query,...cursor})
  if (request!==revision) return
  for (const m of rows) {
    const item=element('article','')
    if (m.sender===current.owner) item.className='mine'
    item.append(element('small',`${m.nickname} · ${new Date(m.time*1000).toLocaleString('zh-CN')}`),element('p',m.body))
    if (m.attachment) {
      const ext=m.attachment.split('.').pop().toLowerCase()
      const tag=/^(jpg|jpeg|webp|png|gif)$/.test(ext)?'img':/^(mp4|mov|webm)$/.test(ext)?'video':/^(wav|mp3|ogg|m4a)$/.test(ext)?'audio':null
      const link=element('a',m.attachment)
      link.href='/media/'+m.id
      link.download=m.attachment
      if (tag) {
        const player=element(tag,'')
        player.controls=true
        player.preload='none'
        player.loading='lazy'
        player.src=link.href
        item.append(player)
      }
      item.append(link)
    }
    feed.append(item)
    cursor={before:m.id,time:m.time}
  }
  if (!rows.length) feed.append(element('p','没有匹配的消息'))
  more.hidden=!next
}
function choose(chat) {
  current=chat
  $('#tools').disabled=false
  for (const button of document.querySelectorAll('nav button')) button.classList.toggle('active',button.value===String(chat.id))
  $('section h2').textContent=chat.name
  $('#count').textContent=`${chat.total} 条 · 最新在前`
  search.hidden=false
  search.reset()
  messages(true).catch(report)
}
function list(target) {
  const visible=chats.filter(c=>c.owner===account.value)
  $('nav').replaceChildren(...visible.map(c=>{
    const button=element('button',c.name)
    button.value=c.id
    button.append(element('small',`${c.peer} · ${c.total} 条`))
    button.onclick=()=>choose(c)
    return button
  }))
  if (visible.length) choose(target || visible[0])
}
async function refresh(id) {
  chats=await api('chats')
  const target=chats.find(c=>c.id===id)
  account.hidden=!chats.length
  account.replaceChildren(...Array.from(new Set(chats.map(c=>c.owner)),name=>new Option(name,name)))
  if (target) account.value=target.owner
  list(target)
}
account.onchange=()=>list()
more.onclick=()=>messages(false).catch(report)
search.onsubmit=e=>{ e.preventDefault(); messages(true).catch(report) }
$('#exit').onclick=()=>api('logout',{}).then(()=>location.reload()).catch(report)
$('#upload').onclick=()=>$('#files').click()
$('#files').onchange=async e=>{
  const files=[...e.target.files]
  e.target.value=''
  $('#upload').disabled=true
  const results=[]
  let id
  for (const file of files) {
    status.textContent=`正在导入 ${file.name}`
    try {
      if (file.size>16*1024**2) throw Error('文件超过 16 MiB')
      const result=await api('import',file)
      id=result.id
      results.push(`${file.name} 新增 ${result.added}，重复 ${result.duplicates}，冲突保留原文 ${result.conflicts}`)
    } catch (err) { results.push(`${file.name} ${err.message}`) }
  }
  $('#upload').disabled=false
  status.textContent=results.join('\n')
  if (id) refresh(id).catch(report)
}
login.onsubmit=async e=>{
  e.preventDefault()
  try { await api('login',Object.fromEntries(new FormData(login))); location.reload() }
  catch (err) { $('#error').textContent=err.message }
}
try {
  const state=await api('status')
  if (state.loggedIn) { $('main').hidden=false; refresh().catch(report) }
  else {
    login.hidden=false
    $('#setup').hidden=!state.setup
    if (state.setup) {
      $('#heading').textContent='设置归档密码'
      login.elements.password.autocomplete='new-password'
      login.elements.password.placeholder='另设至少 12 位密码'
    }
  }
} catch { document.body.textContent='无法连接归档服务，请刷新重试' }

const panel=$('#panel'), feedback=$('#feedback')
let view=0, poll, scope, endpoint='', botUser=''
function task(fn) {
  return async e=>{
    e?.preventDefault()
    const seq=view
    feedback.textContent='处理中…'
    try { await fn(seq); if (seq===view) feedback.textContent='' }
    catch(err) { if (seq===view) feedback.textContent=err.message }
  }
}
function clearView() {
  ++view
  clearTimeout(poll)
  feedback.textContent=''
  $('#secret').textContent=''
  $('#qr').hidden=true
  $('#qr').removeAttribute('src')
  $('#config').reset()
}
$('#tools').onclick=()=>{
  scope=current
  $('#scope').textContent=scope.owner+' / '+scope.name+' · '+scope.peer
  panel.showModal()
  $('[data-tab=report]').click()
}
$('#done').onclick=()=>panel.close()
panel.onclose=clearView
async function reportStats(seq) {
  const s=await api('stats',{id:scope.id})
  if (seq!==view) return
  const box=$('#report')
  box.replaceChildren(element('h3',s.total+' 条消息 · '+s.people+' 位发送人 · '+s.files+' 个附件'))
  for (const [title,rows] of [['活跃发送人',s.senders],['最近 14 个活跃日（北京时间）',s.days]]) {
    box.append(element('h4',title))
    for (const r of rows) {
      const line=element('label',r.nickname||r.day)
      const bar=element('progress','')
      bar.max=Math.max(...rows.map(x=>x.total))
      bar.value=r.total
      line.append(bar,element('span',r.total))
      box.append(line)
    }
  }
}
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick=()=>{
  clearView()
  for (const t of document.querySelectorAll('[data-tab]')) {
    t.classList.toggle('active',t===tab)
    $('#'+t.dataset.tab).hidden=t!==tab
  }
  const action={report:reportStats,bot:seq=>linkBot('status',seq),model:seq=>model('status',seq),bridge:seq=>mcp('status',seq),
    find:()=>{ $('#results').replaceChildren(); $('#lookup').reset() }}[tab.dataset.tab]
  task(action)()
}
$('#lookup').onsubmit=task(async seq=>{
  const q=$('#lookup input').value.trim()
  const rows=await api('search',{id:scope.id,q})
  if (view!==seq) return
  $('#results').replaceChildren(element('small','最近匹配 '+rows.length+' 条，最多显示 50 条'))
  for (const r of rows) {
    const b=element('button',r.name+' · '+r.nickname+' · '+new Date(r.time*1000).toLocaleString()+'\n'+r.body)
    b.onclick=()=>{
      const chat=chats.find(c=>c.id===r.chat)
      if (!chat) return
      panel.close()
      choose(chat)
      $('#search input').value=q
      messages(true).catch(report)
    }
    $('#results').append(b)
  }
})
async function linkBot(action,seq) {
  const r=await api('ilink',{action,id:scope.id,user:botUser})
  if (view!==seq) return
  botUser=r.user||''
  $('#botState').textContent=[r.state,r.name,r.user].filter(Boolean).join(' · ')
  $('#grant').hidden=!r.ready
  $('#connect').hidden=r.ready||r.connected
  $('#qr').hidden=r.ready||r.connected||!['等待扫码','已扫码，等待手机确认'].includes(r.state)
  if (r.qr) $('#qr').src=r.qr
  clearTimeout(poll)
  if (!$('#qr').hidden) poll=setTimeout(task(n=>linkBot('poll',n)),1800)
}
for (const [button,action] of [['connect','qr'],['grant','confirm'],['disconnect','disconnect']]) {
  $('#'+button).onclick=()=>{clearView(); task(n=>linkBot(action,n))()}
}
async function model(action,seq) {
  const r=await api('agent',{...Object.fromEntries(new FormData($('#config'))),action})
  if (seq!==view) return
  $('#config').reset()
  endpoint=r.endpoint||''
  $('#config').elements.endpoint.value=endpoint
  $('#config').elements.model.value=r.model||''
  $('#provider').textContent=r.model?r.model+' · '+endpoint:'尚未配置模型'
  $('#answer').textContent=''
  $('#question').value=''
}
$('#config').onsubmit=task(async n=>{ await model('configure',n); if (view===n) await model('status',n) })
$('#clearModel').onclick=task(n=>model('clear',n))
for (const action of ['ask','summary']) $('#'+action).onclick=task(async seq=>{
  if (!endpoint) throw Error('请先配置模型接口')
  const question=action==='ask'?$('#question').value:'总结近期主题、决定、待办和不确定事项。'
  if (!confirm('允许将本次问题、统计和最多 40 条摘录发送到 '+endpoint+'？')) return
  const r=await api('agent',{action,id:scope.id,question,endpoint})
  if (view===seq) $('#answer').textContent=(r.q?'检索「'+r.q+'」':'最近记录')+' · '+r.count+' 条\n'+r.answer
})
async function mcp(action,n) {
  const r=await api('mcp',{action,id:scope.id})
  if (view!==n) return
  $('#endpoint').textContent=location.origin+'/mcp'
  $('#scopeMcp').textContent=r.name?'当前授权 · '+r.name:'未授权'
  $('#secret').textContent=r.token?'Authorization: Bearer '+r.token:''
}
$('#issueMcp').onclick=task(n=>mcp('issue',n))
$('#revokeMcp').onclick=task(n=>mcp('revoke',n))
