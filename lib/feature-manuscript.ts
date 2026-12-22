import { importMarkdownDocument } from '@/lib/article-blocks'

export function importFeatureManuscript(text: string) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const firstLine = lines.findIndex((line) => line.trim())
  const heading = lines[firstLine]?.match(/^ {0,3}#\s+(.+?)(?:\s+#+)?\s*$/)
  const title = heading?.[1] ?? null
  if (heading) lines.splice(firstLine, 1)

  return { title, contentBlocks: importMarkdownDocument(lines.join('\n')) }
}
