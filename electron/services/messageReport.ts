import { MAIN_MEDIA_TYPE_NAMES, TEXT_LOCAL_TYPES } from './statsConstants'
import { toLocalDateKey } from './statsSqlHelpers'

export interface ReportRow {
  stamp: number
  kind: number
  direction: number | null
  member?: string
  phrase?: string
  seq?: number
}

function increment(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) || 0) + 1)
}

function ranked(map: Map<string, number>) {
  return Array.from(map, ([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count)
}

function interaction(events: number[][]) {
  const starts = [0, 0]
  const delays: number[][] = [[], []]
  let previous: number[] | undefined
  // 每天第一条消息的发送方。回复统计只取 30 分钟内换人发言的间隔。
  for (const event of events.sort((a, b) => a[0] - b[0] || a[2] - b[2])) {
    const [stamp, side] = event
    if (side >= 0) {
      if (!previous || toLocalDateKey(previous[0]) !== toLocalDateKey(stamp)) starts[side]++
      if (previous && previous[1] === 1 - side && stamp - previous[0] <= 1800) {
        delays[side].push(stamp - previous[0])
      }
    }
    previous = event
  }
  const median = delays.map(values => {
    if (!values.length) return null
    values.sort((a, b) => a - b)
    const i = Math.floor(values.length / 2)
    return (values[i] + values[Math.floor((values.length - 1) / 2)]) / 2
  })
  return { starts, median }
}

export function createReport(dual: boolean) {
  const days = new Map<string, number>()
  const types = new Map<string, number>()
  const months = new Map<string, number>()
  const sessions = new Map<string, number>()
  const members = new Map<string, number>()
  const phrases = new Map<string, number>()
  const events: number[][] = []
  const hours = Array<number>(24).fill(0)
  const weekdays = Array<number>(7).fill(0)
  let total = 0, sent = 0, received = 0, first = Infinity, last = 0

  function add(id: string, row: ReportRow) {
    const stamp = Number(row.stamp)
    const date = new Date(stamp * 1000)
    if (!(stamp > 0) || !Number.isFinite(date.getTime())) return
    const day = toLocalDateKey(stamp)
    const side = row.direction == null ? -1 : Number(row.direction)
    const kind = Number(row.kind)
    total++
    if (side === 1) sent++
    if (side === 0) received++
    first = Math.min(first, stamp)
    last = Math.max(last, stamp)
    hours[date.getHours()]++
    weekdays[(date.getDay() + 6) % 7]++
    increment(days, day)
    increment(months, day.slice(0, 7))
    increment(sessions, id)
    increment(types, TEXT_LOCAL_TYPES.some(t => t === kind) ? '文本' : MAIN_MEDIA_TYPE_NAMES[kind] || '其他')
    if (row.member) increment(members, row.member)
    if (dual) {
      events.push([stamp, side === 0 || side === 1 ? side : -1, Number(row.seq || 0)])
      const phrase = row.phrase?.trim()
      if (phrase && phrase.length <= 16 && !/[<>\r\n]|https?:|\d{5}/i.test(phrase)) increment(phrases, phrase)
    }
  }

  function finish() {
    let streak = 0, run = 0, prev = -Infinity
    for (const day of [...days.keys()].sort()) {
      const key = Date.parse(day)
      run = key - prev === 86400000 ? run + 1 : 1
      streak = Math.max(streak, run)
      prev = key
    }
    return {
      total, sent, received, first: first === Infinity ? 0 : first, last, hours, weekdays,
      activeDays: days.size, streak, peak: ranked(days)[0], types: ranked(types),
      months: ranked(months).sort((a, b) => a.id.localeCompare(b.id)),
      sessions: ranked(sessions), members: ranked(members).slice(0, 30),
      phrases: ranked(phrases).filter(p => p.count > 1).slice(0, 10),
      dual: dual ? interaction(events) : null,
    }
  }
  return { add, finish }
}
