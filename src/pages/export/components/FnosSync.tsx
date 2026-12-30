import { useState } from 'react'
import { Button } from '@heroui/react'

export default function FnosSync({ selected, disabled }: { selected: Set<string>; disabled: boolean }) {
  const [owner, setOwner] = useState('')
  const [origin, setOrigin] = useState('')
  const [code, setCode] = useState('')
  const [full, setFull] = useState(false)
  const [media, setMedia] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const api = window.electronAPI.export
  async function load() {
    try {
      const state = await api.fnosStatus()
      setOwner(state.owner)
      setOrigin(state.origin || '')
    } catch (err) { setNotice(String(err)) }
  }
  async function sync() {
    setBusy(true)
    setNotice('正在准备同步…')
    try {
      setNotice(await api.fnosSync([...selected], origin.trim(), code.trim(), full, media))
      setFull(false)
    } catch (err) { setNotice(String(err)) }
    finally { setCode(''); setBusy(false) }
  }
  return <details className="text-sm" onToggle={e => { if (e.currentTarget.open && !owner) void load() }}>
    <summary className="cursor-pointer font-semibold">飞牛同步</summary>
    <div className="mt-2 flex flex-col gap-2">
      <p className="select-text break-all">账号 ID {owner || '未识别'}</p>
      <p>在飞牛「管理同步设备」中为此账号生成配对码。首次上传全部历史，之后回查最近 24 小时。不使用上方日期、格式和附件选项。</p>
      <input className="rounded-lg border p-2" aria-label="飞牛地址" placeholder="https://nas.example.com" value={origin}
        disabled={busy} onChange={e => setOrigin(e.target.value)} />
      <input className="rounded-lg border p-2" aria-label="配对码" placeholder="配对码（已配对请留空）" type="password"
        autoComplete="off" disabled={busy} value={code} onChange={e => setCode(e.target.value)} />
      <label><input type="checkbox" checked={media} disabled={busy} onChange={e=>setMedia(e.target.checked)} /> 包含可导出的图片、视频、语音及文件（首次全量）</label>
      <label><input type="checkbox" checked={full} disabled={busy} onChange={e=>setFull(e.target.checked)} /> 重新扫描全部历史</label>
      <Button variant="secondary" isDisabled={disabled || busy || !owner || !origin || !selected.size}
        onPress={sync}>同步所选 {selected.size} 个会话</Button>
      <p className="break-all" role="status">{notice}</p>
    </div>
  </details>
}
