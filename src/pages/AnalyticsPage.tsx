import { useEffect, useRef, useState } from 'react'
import type { MessageReport, ReportContact, ReportFilter } from '../types/messageReport'
import { useAppStore } from '../stores/appStore'

const panel = 'rounded-2xl border border-divider bg-surface p-5 min-w-0'
const field = 'rounded-xl border border-divider bg-background px-3 py-2 text-sm min-w-0'
const button = 'rounded-xl bg-accent px-5 py-2 text-sm font-medium text-accent-foreground disabled:opacity-50'
const currentYear = new Date().getFullYear()
const format = (value: number) => value.toLocaleString('zh-CN')
const time = (stamp: number) => new Date(stamp * 1000).toLocaleString('zh-CN', { hour12: false })

function Bars({ title, rows }: { title: string; rows: { id: string; count: number }[] }) {
  const max = Math.max(1, ...rows.map(r => r.count))
  return <section className={panel}>
    <h3 className="mb-4 font-semibold">{title}</h3>
    <div className="max-h-72 space-y-2 overflow-auto pr-2">
      {rows.map(({ id, count }, index) => <div key={index} className="flex items-center gap-3 text-sm">
        <span className="w-1/3 truncate" title={id}>{id}</span>
        <div className="h-2 flex-1 rounded-full bg-accent-soft">
          <div className="h-full rounded-full bg-accent" style={{ width: count / max * 100 + '%' }} />
        </div>
        <span className="w-16 text-right tabular-nums">{format(count)}</span>
      </div>)}
      {!rows.length && <p className="text-sm text-muted">暂无可用数据</p>}
    </div>
  </section>
}

function Results({ data, names, title, single }: {
  data: MessageReport; names: Map<string, string>; title: string; single: boolean
}) {
  if (!data.total) return <p className={panel}>所选范围内没有可统计的消息，请调整日期或会话。</p>
  const peakHour = data.hours.indexOf(Math.max(...data.hours))
  const unknown = data.total - data.sent - data.received
  const save = () => {
    const sessions = data.sessions.map(({ id, count }) => ({ name: names.get(id) || id, count }))
    const members = data.members.map(({ id, count }) => ({ name: data.memberNames[id] || id, count }))
    const json = JSON.stringify({ ...data, title, sessions, members, memberNames: undefined }, null, 2)
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    link.download = '本地消息报告.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 5000)
  }
  return <>
    <section className="rounded-2xl bg-accent-soft p-5 text-accent-soft-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="truncate text-lg font-semibold">{title}</h2>
        <button className="shrink-0 text-sm underline" onClick={save}>保存 JSON</button>
      </div>
      <div className="my-5 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {([['消息总数', data.total], ['我发送的', data.sent], ['收到的', data.received], ['活跃天数', data.activeDays]] as const)
          .map(([label, value]) => <div key={label}><p className="text-xs">{label}</p>
            <strong className="text-2xl tabular-nums">{format(value)}</strong></div>)}
      </div>
      <p className="text-sm">最长连续聊天 {data.streak} 天 · 最活跃的一天是 {data.peak.id}，共 {format(data.peak.count)} 条 · 高峰时段 {peakHour}–{peakHour + 1} 时</p>
      <p className="mt-2 text-xs">首末消息　{time(data.first)} — {time(data.last)}{unknown > 0 && ` · ${format(unknown)} 条无法识别收发方向`}</p>
    </section>
    {data.dual && <section className={panel}>
      <h3 className="font-semibold">双人互动</h3>
      <div className="my-3 grid grid-cols-2 gap-4">{data.dual.starts.map((count, i) =>
        <div key={i}><strong>{i ? '我' : '对方'}</strong>
          <p className="mt-1 text-sm">先开口 {count} 天 · 回复中位数 {data.dual!.median[i] == null ? '暂无' : data.dual!.median[i] + ' 秒'}</p>
        </div>)}</div>
      <p className="text-xs text-muted">按每天首条消息判断谁先开口。回复间隔只统计双方在 30 分钟内交替发言的情况。</p>
    </section>}
    <div className="grid gap-4 lg:grid-cols-2">
      {!single && <Bars title={`会话排行 · ${data.sessions.length} 个会话`} rows={data.sessions.slice(0, 30).map(r => ({ ...r, id: names.get(r.id) || r.id }))} />}
      {single && !data.dual && <Bars title="群成员发言排行" rows={data.members.map(r => ({ ...r, id: data.memberNames[r.id] || r.id }))} />}
      {data.dual && <Bars title="双方常用短语 · 至少两次" rows={data.phrases} />}
      <Bars title="消息类型" rows={data.types} />
      <Bars title="每月消息量" rows={data.months} />
      <Bars title="星期分布" rows={data.weekdays.map((count, i) => ({ id: '周' + '一二三四五六日'[i], count }))} />
    </div>
    <section className={panel}>
      <h3 className="mb-4 font-semibold">24 小时分布</h3>
      <div className="flex h-36 gap-1">{data.hours.map((count, i) =>
        <div key={i} title={`${i} 时 · ${format(count)} 条`} className="flex min-w-0 flex-1 flex-col justify-end text-center text-xs text-muted">
          <div className="mb-1 rounded-t bg-accent" style={{ height: count / data.hours[peakHour] * 82 + '%' }} />{i}
        </div>)}</div>
    </section>
  </>
}

export default function AnalyticsPage({ annual = false }: { annual?: boolean }) {
  const account = useAppStore(s => s.userInfo?.wxid)
  const connected = useAppStore(s => s.isDbConnected)
  return connected && account ? <Analysis key={account + annual} annual={annual} /> :
    <p className={panel}>请先在数据管理中连接微信账号。</p>
}

function Analysis({ annual }: { annual: boolean }) {
  const api = window.electronAPI.chat
  const [contacts, setContacts] = useState<ReportContact[]>()
  const [retry, setRetry] = useState(0)
  const [scope, setScope] = useState<ReportFilter['scope']>('all')
  const [session, setSession] = useState('')
  const [excluded, setExcluded] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [year, setYear] = useState(annual ? String(currentYear) : '')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [progress, setProgress] = useState<number>()
  const [error, setError] = useState('')
  const [data, setData] = useState<MessageReport>()
  const run = useRef(0)
  const busy = progress !== undefined

  useEffect(() => {
    let alive = true
    setError('')
    api.reportContacts().then(items => { if (alive) setContacts(items) })
      .catch(e => { if (alive) setError(String(e)) })
    const off = api.onReportProgress(value => setProgress(p => p === undefined ? undefined : value))
    return () => {
      alive = false
      run.current++
      off()
      void api.cancelReport()
    }
  }, [retry])

  const options = contacts?.filter(c => (scope === 'all' || c.group === (scope === 'group'))
    && (c.id === session || (c.name + c.id).toLowerCase().includes(search.trim().toLowerCase()))) || []
  const selected = contacts?.find(c => c.id === session)
  const label = selected ? selected.name + (selected.group ? ' · 群聊' : ' · 双人报告') :
    { all: '全部会话', private: '全部私聊', group: '全部群聊' }[scope]
  const period = year ? year + ' 年度报告' : from || to ? `${from || '最早'} 至 ${to || '最近'}` : '全部时间'

  async function generate() {
    const token = ++run.current
    setError('')
    setData(undefined)
    const start = year ? new Date(+year, 0, 1) : from ? new Date(from + 'T00:00:00') : undefined
    const end = year ? new Date(+year + 1, 0, 1) : to ? new Date(to + 'T00:00:00') : undefined
    if (!year && end) end.setDate(end.getDate() + 1)
    setProgress(0)
    try {
      const result = await api.report({ session, scope, excluded: session ? [] : excluded,
        start: start && start.getTime() / 1000, end: end && end.getTime() / 1000 })
      if (token === run.current) setData(result)
    } catch (e) {
      if (token === run.current) setError(String(e))
    } finally {
      if (token === run.current) setProgress(undefined)
    }
  }

  return <div className="mx-auto max-w-6xl space-y-4 pb-28">
    <h1 className="text-2xl font-semibold">消息分析</h1>
    <p className="text-sm text-muted">仅在本机统计可识别的私聊和群聊，排除系统消息和公众号。选择好友可查看双人报告，选择群聊可查看发言排行。</p>
    <section className={panel}>
      <fieldset disabled={busy || !contacts} className="space-y-3" onChange={() => { setData(undefined); setError('') }}>
        <div className="flex flex-wrap gap-2">
          <select aria-label="会话类别" className={field} value={scope} onChange={e => { setScope(e.target.value as ReportFilter['scope']); setSession('') }}>
            <option value="all">全部会话</option><option value="private">私聊</option><option value="group">群聊</option>
          </select>
          <input className={field} placeholder="搜索昵称或微信号" value={search} onChange={e => { setSearch(e.target.value); setSession('') }} />
          <select aria-label="分析会话" className={field + ' flex-1'} value={session} onChange={e => setSession(e.target.value)}>
            <option value="">汇总所选类别（搜索仅筛选列表）</option>
            {options.map(c => <option key={c.id} value={c.id}>{c.name} · {c.id}</option>)}
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="报告年份" className={field} value={year} onChange={e => setYear(e.target.value)}>
            <option value="">全部或自选日期</option>
            {Array.from({ length: currentYear - 2010 }, (_, i) => <option key={i} value={currentYear - i}>{currentYear - i} 年度报告</option>)}
          </select>
          {!year && <><input aria-label="开始日期" className={field} type="date" value={from} onChange={e => setFrom(e.target.value)} />
            至 <input aria-label="结束日期" className={field} type="date" value={to} onChange={e => setTo(e.target.value)} /></>}
        </div>
        {!session && <details className="text-sm">
          <summary className="cursor-pointer">排除会话（已选 {excluded.length}）</summary>
          <div className="mt-2 grid max-h-40 grid-cols-2 gap-1 overflow-auto">
            {options.map(c => <label className="truncate" key={c.id}><input type="checkbox" checked={excluded.includes(c.id)}
              onChange={e => setExcluded(e.target.checked ? [...excluded, c.id] : excluded.filter(id => id !== c.id))} /> {c.name} · {c.id}</label>)}
          </div>
        </details>}
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
        {busy ? <><progress value={progress} max="100" />扫描消息表 {progress}%
          <button className={field} onClick={() => { run.current++; setProgress(undefined); void api.cancelReport() }}>取消</button></> :
          <button className={button} disabled={!contacts?.length} onClick={generate}>生成报告</button>}
        {contacts?.length ? <span className="text-muted">{period} · {label}</span> : null}
        {!contacts && !error && '正在读取会话…'}
        {contacts?.length === 0 && '未找到可分析的会话'}
        {error && <span role="alert" className="break-all text-danger">{error}</span>}
        {!contacts && error && <button onClick={() => setRetry(retry + 1)}>重试</button>}
      </div>
    </section>
    {data && <Results data={data} title={period + ' · ' + label} single={!!session} names={new Map(contacts?.map(c => [c.id, c.name]))} />}
  </div>
}
