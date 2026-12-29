import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { detectEditorialImageMime } from '../lib/editorial-media'
import { sha256, type PressAsset, type PressMetadata } from '../lib/press-release'
import { normalizePressProvider } from '../lib/press-editorial'

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const MAX_TEXT_BYTES = 512 * 1024

export type GmailPart = {
  mimeType?: string
  filename?: string
  headers?: { name: string; value: string }[]
  body?: { data?: string; attachmentId?: string; size?: number }
  parts?: GmailPart[]
}
export type GmailMessage = { id: string; labelIds?: string[]; internalDate?: string; payload?: GmailPart }
export type GmailThread = { id: string; messages: GmailMessage[] }

export function header(part: GmailPart | undefined, name: string): string {
  const value = part?.headers?.find(item => item.name.toLowerCase() === name.toLowerCase())?.value ?? ''
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (encoded, charset: string, encoding: string, content: string) => {
    try {
      const bytes = encoding.toLowerCase() === 'b' ? Buffer.from(content, 'base64')
        : Buffer.from(content.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1')
      return new TextDecoder(charset, { fatal: true }).decode(bytes)
    } catch { return encoded }
  })
}

function htmlText(html: string): string {
  return html.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*href=["'](https?:\/\/[^"'<>\s]+)["'][^>]*>/gi, '\n$1 ')
    .replace(/<\/?(?:p|div|br|li|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()
}

export async function extractDocument(bytes: Buffer, mime: string): Promise<string> {
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('문서 크기 제한 초과')
  const pdf = mime === 'application/pdf'
  if (pdf && bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('PDF 파일 형식 오류')
  if (!pdf && bytes.subarray(0, 2).toString() !== 'PK') throw new Error('DOCX 파일 형식 오류')
  const child = spawn(pdf ? 'pdftotext' : 'python3', pdf ? ['-layout', '-', '-'] : [join(__dirname, 'press-docx.py')], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  return await new Promise((resolve, reject) => {
    const output: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => { child.kill(); reject(new Error('문서 추출 시간 초과')) }, 30_000)
    child.on('error', () => { clearTimeout(timer); reject(new Error('문서 추출 도구를 실행할 수 없습니다.')) })
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_TEXT_BYTES) {
        child.kill()
        reject(new Error('추출된 텍스트 크기 제한 초과'))
      } else output.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      const text = Buffer.concat(output).toString('utf8').trim()
      if (code !== 0 || !text) reject(new Error('문서 텍스트 추출 실패 (스캔 PDF 포함)'))
      else resolve(text)
    })
    child.stdin.end(bytes)
  })
}

function sourceFields(text: string, sender: string) {
  const provider = normalizePressProvider(text, sender)
  const credits = Array.from(new Set(Array.from(text.matchAll(/^(?:사진|이미지|photo|image)\s*(?:제공|크레딧|credit)\s*[:：]\s*([^\n]{1,120})/gim), match => match[1].trim())))
  const credit = credits.length === 1 ? credits[0] : ''
  const embargoLines = text.split('\n').filter(line => /embargo|엠바고|(?:보도|공개)\s*(?:유예|가능|금지|시점)/i.test(line))
  const embargoHint = embargoLines.join('\n').slice(0, 1000)
  const noEmbargo = /(?:no embargo|embargo\s*[:：]\s*(?:none|no)|엠바고\s*[:：]?\s*없음)/i.test(embargoHint)
  const dates = embargoLines.flatMap(line => Array.from(line.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})/g), match => match[0]))
  const embargoUntil = !noEmbargo && dates.length === 1 && Number.isFinite(Date.parse(dates[0])) ? new Date(dates[0]).toISOString() : null
  const links = Array.from(new Set(text.match(/https?:\/\/[^\s<>"'\])]+/g) ?? [])).slice(0, 30)
  return { provider: /@/.test(provider) ? '' : provider, credit, embargoHint, embargoKnown: Boolean(embargoUntil || (noEmbargo && dates.length === 0 && embargoLines.length === 1)), embargoUntil, links }
}

export async function collectThreadMaterials(thread: GmailThread, dependencies: {
  attachment: (messageId: string, attachmentId: string) => Promise<Buffer>
  store: (asset: PressAsset, bytes: Buffer) => Promise<void>
  extract?: typeof extractDocument
}, mailbox: string): Promise<{ rawText: string; metadata: PressMetadata; errors: string[] }> {
  const parts: string[] = []
  const assets = new Map<string, PressAsset>()
  const errors: string[] = []
  let sender = ''
  let subject = ''
  const key = sha256(mailbox + ':' + thread.id)
  const extract = dependencies.extract ?? extractDocument
  let total = 0

  async function bytesFor(part: GmailPart, messageId: string) {
    if ((part.body?.size ?? 0) > MAX_ATTACHMENT_BYTES) throw new Error('첨부파일 크기 제한 초과')
    const bytes = part.body?.attachmentId
      ? await dependencies.attachment(messageId, part.body.attachmentId)
      : Buffer.from(part.body?.data ?? '', 'base64url')
    total += bytes.length
    if (bytes.length > MAX_ATTACHMENT_BYTES || total > 100 * 1024 * 1024) throw new Error('자료 크기 제한 초과')
    return bytes
  }
  async function visit(part: GmailPart, messageId: string) {
    if (part.parts?.length) {
      const children = part.mimeType === 'multipart/alternative' && part.parts.some(child => child.mimeType === 'text/plain')
        ? part.parts.filter(child => child.mimeType !== 'text/html') : part.parts
      for (const child of children) await visit(child, messageId)
      return
    }
    const name = (part.filename ?? '').slice(0, 250)
    if (!name && ['text/plain', 'text/html'].includes(part.mimeType ?? '')) {
      const text = (await bytesFor(part, messageId)).toString('utf8')
      parts.push(part.mimeType === 'text/html' ? htmlText(text) : text)
      return
    }
    if (!name && !part.body?.attachmentId) return
    try {
      const bytes = await bytesFor(part, messageId)
      const id = sha256(bytes)
      if (assets.has(id)) return
      const imageMime = detectEditorialImageMime(bytes)
      const mime = imageMime ?? part.mimeType ?? 'application/octet-stream'
      const asset: PressAsset = { id, name: name || 'attachment', path: key + '/' + id, mime, size: bytes.length, credit: '', image: Boolean(imageMime) }
      await dependencies.store(asset, bytes)
      assets.set(id, asset)
      if (mime === 'application/pdf' || /\.pdf$/i.test(name)) parts.push('[' + name + ']\n' + await extract(bytes, 'application/pdf'))
      else if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || /\.docx$/i.test(name)) parts.push('[' + name + ']\n' + await extract(bytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'))
      else if (/\.(doc|pptx?|zip|rar|heic|tiff?)$/i.test(name) || (mime.startsWith('image/') && !imageMime)) errors.push('지원되지 않는 첨부 형식: ' + name)
    } catch (error) {
      errors.push((name || '첨부파일') + ': ' + (error instanceof Error ? error.message : '처리 실패'))
    }
  }
  for (const message of thread.messages) {
    const from = header(message.payload, 'From')
    if (!sender && from && !from.toLowerCase().includes(mailbox.toLowerCase())) sender = from
    if (!subject) subject = header(message.payload, 'Subject')
    if (message.payload) {
      try { await visit(message.payload, message.id) } catch { errors.push('이메일 본문 추출 실패') }
    }
  }
  const extractedText = parts.join('\n\n').trim()
  const rawText = extractedText ? (subject ? '[메일 제목] ' + subject + '\n\n' : '') + extractedText : ''
  const fields = sourceFields(rawText, sender)
  if (!rawText) errors.push('수집된 텍스트 없음')
  if (rawText.length > 30_000) errors.push('자료 텍스트 크기 제한 초과 (편집인 원문 정리 필요)')
  if (fields.links.some(link => /(?:drive\.google\.com|dropbox\.com|wetransfer\.com|we\.tl|docs\.google\.com|press[-_]?kit|\.(?:pdf|docx)(?:[?#]|$))/i.test(link)) && !Array.from(assets.values()).some(asset => /pdf|wordprocessingml/.test(asset.mime))) {
    errors.push('외부 프레스킷 링크는 원본 확보가 필요합니다.')
  }
  const received = thread.messages.map(message => Number(message.internalDate)).filter(value => Number.isFinite(value) && value > 0 && value < 8.64e15)
  const metadata: PressMetadata = {
    threadId: thread.id, messageIds: thread.messages.map(message => message.id), subject,
    receivedAt: received.length ? new Date(Math.min(...received)).toISOString() : null,
    provider: fields.provider, links: fields.links, embargoHint: fields.embargoHint,
    embargoKnown: fields.embargoKnown, embargoUntil: fields.embargoUntil,
    assets: Array.from(assets.values()).map(asset => {
      if (!asset.image) return asset
      const description = rawText.split('\n').find(line => line.toLowerCase().includes(asset.name.toLowerCase()))?.trim().slice(0, 250)
      const specific = description?.match(/(?:사진\s*제공|이미지\s*제공|credit|크레딧)\s*[:：]\s*(.{1,120})/i)?.[1]?.trim()
      return { ...asset, description, credit: specific || fields.credit }
    }),
  }
  return { rawText, metadata, errors }
}
