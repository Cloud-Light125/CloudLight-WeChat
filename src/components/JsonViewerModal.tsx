import { Check, Copy, Xmark } from '@gravity-ui/icons'
import { useState, useMemo } from 'react'
import './JsonViewerModal.scss'

interface JsonViewerModalProps {
  data: any
  title?: string
  onClose: () => void
}

// 简单的 JSON 语法高亮
function highlightJson(obj: unknown) {
  const json = JSON.stringify(obj, null, 2) ?? 'null'
  return json.split(/("(?:\\.|[^"\\])*"|\btrue\b|\bfalse\b|\bnull\b|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g)
    .map((part, i, parts) => {
      if (i % 2 === 0) return part
      const type = part.startsWith('"') ? (parts[i + 1]?.startsWith(':') ? 'key' : 'string')
        : part === 'null' ? 'null' : /true|false/.test(part) ? 'boolean' : 'number'
      return <span key={i} className={'json-' + type}>{part}</span>
    })
}

export function JsonViewerModal({ data, title = '原始数据', onClose }: JsonViewerModalProps) {
  const [copied, setCopied] = useState(false)

  const highlightedJson = useMemo(() => highlightJson(data), [data])

  const handleCopy = () => {
    const jsonStr = JSON.stringify(data, null, 2)
    navigator.clipboard.writeText(jsonStr).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const handleOverlayClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      onClose()
    }
  }

  return (
    <div className="json-viewer-modal-overlay" onClick={handleOverlayClick}>
      <div className="json-viewer-modal">
        <div className="json-viewer-header">
          <h3>{title}</h3>
          <div className="json-viewer-actions">
            <button 
              className="copy-btn" 
              onClick={handleCopy}
              title="复制到剪贴板"
            >
              {copied ? <Check width={16} height={16} /> : <Copy width={16} height={16} />}
              {copied ? '已复制' : '复制'}
            </button>
            <button className="close-btn" onClick={onClose} title="关闭">
              <Xmark width={20} height={20} />
            </button>
          </div>
        </div>
        <div className="json-viewer-content">
          <pre>{highlightedJson}</pre>
        </div>
      </div>
    </div>
  )
}
