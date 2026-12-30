import base from './edm-entities-v2.json'
import policy from './entity-surface-policy.json'
import dictionary from './article-names.json'
import { findSourceEntities } from './article-grounding'

type Entry = { en: string; ko: string | null; names: string[]; mode: string }
const entries: Record<string, Entry> = dictionary
const surfaces = new Map<string, string>()
const fold = (s: string) => s.normalize('NFKC').toLowerCase()
for (const [id, row] of Object.entries(entries)) {
  for (const name of row.names) {
    const key = fold(name.trim())
    if (key.length < 2) continue
    surfaces.set(key, surfaces.has(key) && surfaces.get(key) !== id ? '' : id)
  }
}
const asciiWord = /[\p{Script=Latin}\d_]/u
const contextual = /^(?:MK|VENT|OUTPUT|Luka|Field Day|ADVANCED|Dimension|Disclosure|Excision|Pendulum|Orbital|Underworld|Transients|Black Coffee|SLANDER|Time Warp|CAPSULE|Bicep|Caribou|Flume|Mignon|JNS)$/i

export function articleNameRules(source: string) {
  const text = source.normalize('NFKC')
  const lower = fold(text)
  const hits: { start: number; end: number; id: string; raw: string }[] = []
  function match(key: string, id: string) {
    const row = entries[id]
    if (!row || !key) return
    for (let i = lower.indexOf(key); i >= 0; i = lower.indexOf(key, i + key.length)) {
      const end = i + key.length
      const raw = text.slice(i, end)
      if ((asciiWord.test(key[0]) && asciiWord.test(text[i - 1] ?? '')) ||
          (asciiWord.test(key.at(-1)!) && asciiWord.test(text[end] ?? ''))) continue
      if (contextual.test(row.en) && !/(?:DJ|producer|festival|club|lineup|클럽|프로듀서)\s*$/i.test(text.slice(Math.max(0,i-20),i)) &&
          !/^\s+(?:DJ|festival|club|records|remix)\b/i.test(text.slice(end))) continue
      if (row.mode === 'observed' && !row.ko && raw === raw.toLowerCase() && /[a-z]/.test(raw)) continue
      hits.push({ start: i, end, id, raw })
    }
  }
  for (const [key,id] of surfaces) if (id) match(key,id)
  for (const item of findSourceEntities(source,base.entities,policy)) {
    for (const name of [item.en,...item.aliases_en]) match(fold(name),item.id)
  }
  const used: typeof hits = []
  const rules = new Map<string,string>()
  for (const hit of hits.sort((a,b) => (b.end-b.start)-(a.end-a.start))) {
    if (used.some(h => hit.start < h.end && hit.end > h.start)) continue
    used.push(hit)
    const { en, ko, mode } = entries[hit.id]
    if (mode === 'observed' && !ko && asciiWord.test(hit.raw)) continue
    const target = ko || (mode === 'observed' ? '일반명으로 설명(음역 금지)' : en)
    rules.set(hit.raw, '- ' + hit.raw + ' → ' + target)
  }
  return ['같은 대상을 가리킬 때만 적용하세요. 행사별 지역·회차를 유지하고 다른 행사와 혼동하지 마세요. 지명은 단독일 때만 번역하세요. 미등록 예명은 원문 영문을 유지하고 독음이 불확실한 현지 명칭은 일반명으로 설명하세요.',
    ...Array.from(rules.values()).slice(0,32)].join('\n')
}
