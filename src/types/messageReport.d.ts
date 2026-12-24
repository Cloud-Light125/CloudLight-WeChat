export interface ReportFilter {
  session: string
  scope: 'all' | 'private' | 'group'
  start?: number
  end?: number
  excluded: string[]
}

export interface ReportContact { id: string; name: string; group: boolean }
interface Count { id: string; count: number }

export interface MessageReport {
  total: number
  sent: number
  received: number
  first: number
  last: number
  hours: number[]
  weekdays: number[]
  activeDays: number
  streak: number
  peak: Count
  types: Count[]
  months: Count[]
  sessions: Count[]
  members: Count[]
  phrases: Count[]
  dual: { starts: number[]; median: (number | null)[] } | null
  memberNames: Record<string, string>
}
