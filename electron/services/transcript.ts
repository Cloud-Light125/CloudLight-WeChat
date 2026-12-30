import type { ChatLabExport } from './exportService'

function xml(text: string) {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function transcriptRows(data: ChatLabExport) {
  return data.messages.map(m => ({
    label: new Date(m.timestamp * 1000).toLocaleString('zh-CN', { hour12: false }) + '  ' + (m.groupNickname || m.accountName || m.sender),
    text: m.content || '[媒体消息]'
  }))
}

export function trainingData(data: ChatLabExport, format: 'sharegpt' | 'alpaca') {
  const owner = data.meta.ownerId
  if (!owner) throw new Error('缺少账号标识')
  const lines: string[] = []
  for (let i = 1; i < data.messages.length; i++) {
    const a = data.messages[i - 1], b = data.messages[i]
    if (a.type !== 0 || b.type !== 0 || !a.content || !b.content || !a.sender ||
        a.sender === owner || b.sender !== owner || b.timestamp - a.timestamp > 600) continue
    lines.push(JSON.stringify(format === 'alpaca'
      ? { instruction: a.content, input: '', output: b.content }
      : { conversations: [{ from: 'human', value: a.content }, { from: 'gpt', value: b.content }] }))
  }
  if (!lines.length) throw new Error('没有可导出的相邻文本问答')
  return lines.join('\n') + '\n'
}

export async function wordDocument(data: ChatLabExport) {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  const paragraph = (text: string, heading = false) =>
    '<w:p><w:r>' + (heading ? '<w:rPr><w:b/><w:color w:val="245568"/></w:rPr>' : '') +
    '<w:t xml:space="preserve">' + xml(text).replace(/\r?\n/g, '</w:t><w:br/><w:t xml:space="preserve">') + '</w:t></w:r></w:p>'
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraph(data.meta.name, true) + transcriptRows(data).map(m => paragraph(m.label, true) + paragraph(m.text)).join('') +
    '</w:body></w:document>')
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

export function printable(data: ChatLabExport) {
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<style>body{font:11pt/1.6 sans-serif;overflow-wrap:anywhere}h1,b{color:#245568}b{display:block;break-after:avoid;font-size:9pt}p{white-space:pre-wrap;margin:0 0 14pt}</style><h1>' +
    xml(data.meta.name) + '</h1>' + transcriptRows(data).map(m => '<b>' + xml(m.label) + '</b><p>' + xml(m.text) + '</p>').join('')
}
