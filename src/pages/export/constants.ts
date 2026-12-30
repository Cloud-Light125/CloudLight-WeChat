import { CurlyBrackets, Database, FileCode, FileText, LayoutCells, LayoutHeaderCellsLarge } from '@gravity-ui/icons'
import type { FormatOption } from './types'

export const chatFormatOptions: FormatOption[] = [
  { value: 'chatlab', label: 'ChatLab', icon: FileCode, desc: '标准格式，支持其他软件导入' },
  { value: 'chatlab-jsonl', label: 'ChatLab JSONL', icon: FileCode, desc: '流式格式，适合大量消息' },
  { value: 'pdf', label: 'PDF', icon: FileText, desc: 'A4 文本记录，适合打印' },
  { value: 'docx', label: 'Word', icon: FileText, desc: '可编辑的 DOCX 文本记录' },
  { value: 'sharegpt', label: 'ShareGPT', icon: FileCode, desc: '相邻文本问答，含对方原文，请确认授权' },
  { value: 'alpaca', label: 'Alpaca', icon: FileCode, desc: '指令数据 JSONL，含对方原文，请确认授权' },
  { value: 'json', label: 'JSON', icon: CurlyBrackets, desc: '详细格式，包含完整消息信息' },
  { value: 'html', label: 'HTML', icon: FileText, desc: '网页格式，可直接浏览' },
  { value: 'txt', label: 'TXT', icon: LayoutCells, desc: '纯文本，通用格式' },
  { value: 'excel', label: 'Excel', icon: LayoutHeaderCellsLarge, desc: '电子表格，适合统计分析' },
  { value: 'sql', label: 'PostgreSQL', icon: Database, desc: '数据库脚本，便于导入到数据库' }
]
