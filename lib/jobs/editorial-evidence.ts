import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

type Story = { title: string; content: string }

export function isBlockedSource(text: string) {
  return /^\s*(?:Attention Required! \| Cloudflare|Gateway time-out|Just a moment\.\.\.|Sorry, you have been blocked)/i.test(text)
}

export async function recoverArticleBody(text: string | null, refetch: () => Promise<string>) {
  const result = !text?.trim() || isBlockedSource(text) ? await refetch() : text
  return isBlockedSource(result) ? '' : result
}

// Only narrow the geographic evidence when one source has a distinctive
// headline match and another has none, including translated artist names.
export function countryEvidenceForStory(
  sources: Story[], story: Story, names: { en: string; ko: string }[],
) {
  if (sources.length < 2) return sources
  const tokens = (value: string) => value.toLowerCase().match(/[a-z0-9À-ž]{4,}/gu)
    ?.filter(t => !/^(?:with|from|have|this|their|album|music|first|release|presents|house|techno|\d+)$/.test(t)) ?? []
  const text = story.title + '\n' + story.content
  const target = new Set(tokens(text + ' ' + names.filter(n => text.includes(n.ko)).map(n => n.en).join(' ')))
  const matches = sources.map(source => new Set(tokens(source.title).filter(t => target.has(t))))
  const works = [...story.title.matchAll(/[‘'“"]([^’'”"\n]{6,60})[’'”"]/g)]
    .map(m => m[1].toLowerCase()).filter(t => /[a-z]/.test(t))
  const sameWork = (s: Story) => works.some(w => s.content.toLowerCase().includes(w))
  if (!matches.some((set, i) => set.size >= 2 || (set.size && sameWork(sources[i])))) return sources
  return sources.filter((source, i) => matches[i].size > 0 || tokens(source.title).length < 2 ||
    /[ぁ-ヿ一-龥가-힣]/.test(source.title) || sameWork(source) || tokens(source.content).some(t => t.length > 5 && target.has(t)))
}

export async function traceEditorialStages(input: {
  clusterId: string; attempt: number; model: string; parsed: Story; generated: Story
  issues: (string | null)[]
}) {
  const { parsed, generated, ...meta } = input
  const changed = (['title', 'content'] as const).filter(k => parsed[k] !== generated[k])
  console.info('editorial-stages', { ...meta, changed })
  if (process.env.EDITORIAL_TRACE !== '1') return
  try {
    const dir = join(process.cwd(), 'logs', 'editorial-stages')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const snapshot = ({ title, content }: Story) => ({ title, content })
    await writeFile(join(dir, randomUUID() + '.json'), JSON.stringify({
      ...meta, at: new Date().toISOString(), before: snapshot(parsed), after: snapshot(generated),
    }), { flag: 'wx', mode: 0o600 })
  } catch {
    console.warn('editorial-stages: 로컬 기록 실패', meta.clusterId)
  }
}
