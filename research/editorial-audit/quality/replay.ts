// Offline replay. Never contacts the worker, database or model.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { cleanArticleText } from '../../../lib/article-extraction'
import * as current from '../../../lib/article-grounding'
import { countryEvidenceForStory, isBlockedSource } from '../../../lib/jobs/editorial-evidence'
import { countryTags, geographicSource } from '../../../lib/country-generation'
import dict from '../../../lib/edm-entities-v2.json'
import policy from '../../../lib/entity-surface-policy.json'

type Sample = {
  index: number; kind: string; sources: { title: string; content: string | null }[]
  published: { title: string; content: string }
  edits: { field: string; before: string; after: string }[]
}
const cases: Sample[] = JSON.parse(readFileSync('logs/editorial-quality/corpus.json', 'utf8'))
const loadModule = createRequire(import.meta.url)
const old = process.argv[2]
const prior: typeof current = old ? loadModule(resolve(old, 'article-grounding.ts')) : current
const priorClean: typeof cleanArticleText = old ? loadModule(resolve(old, 'article-extraction.ts')).cleanArticleText : cleanArticleText
function run(sample: Sample, baseline: boolean, corrected: boolean) {
  const lib = baseline ? prior : current
  const clean = baseline ? priorClean : cleanArticleText
  const sources = lib.prepareGroundingSources(sample.sources.map(s => ({
    title: clean(s.title, 500),
    content: clean(clean(s.content ?? '', 3000), 2500, { preserveParagraphBreaks: true }),
  })).filter(s => s.content.length >= 80 && (baseline ||
    !isBlockedSource(s.content))))
  const story = { ...sample.published }
  if (corrected) for (const e of sample.edits) {
    if (e.field === 'title' || e.field === 'content') story[e.field] = story[e.field].replace(e.before, () => e.after)
  }
  story.content = story.content.split('*이 기사는')[0]
  const sourceEvidence = lib.buildGroundingEvidence(sources)
  const names = lib.getSourceDisplayNames(sourceEvidence, dict.entities, policy)
  const check = lib.validateArticleGrounding({ ...story, sourceEvidence, entities: dict.entities, policy })
  const selected = baseline ? sources : countryEvidenceForStory(sources, story, names)
  return {
    length: sourceEvidence.length, sources: sources.length,
    issues: check.issues.map(i => i.code + '/' + (i.entity?.en ?? '')),
    ...(sample.index === 727 ? { toronto: countryTags([{code:'ca', evidence:'Toronto'}],
      selected.map(s => geographicSource(s.content)).join('\n')) } : {}),
  }
}
const result = cases.map(c => ({
  index: c.index, kind: c.kind, ...(old ? { before: run(c, true, false) } : {}),
  after: run(c, false, false), corrected: run(c, false, true),
}))
process.stdout.write(JSON.stringify(result, null, 2) + '\n')
