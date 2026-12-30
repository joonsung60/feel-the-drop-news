import * as names from '../lib/article-names'
import * as countryGeneration from '../lib/country-generation'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as blocks from '../lib/article-blocks'
import * as release from '../lib/press-release'
import * as editorial from '../lib/press-editorial'
import * as prompts from '../lib/prompts'
import * as taxonomy from '../lib/taxonomy'
import displayNames from '../lib/display-names.json'
import * as grounding from '../lib/article-grounding'
import entityDict from '../lib/edm-entities-v2.json'
import entitySurfacePolicy from '../lib/entity-surface-policy.json'

const compiled = ts.transpileModule(readFileSync('lib/jobs/generate-from-text-source.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText
const sourceId = '15151515-1515-4111-8111-151515151515'

function harness(options: { generated?: boolean; errors?: string[]; invalid?: boolean; material?: string; pressModel?: string } = {}) {
  const draftWrites: Array<Record<string, unknown>> = []
  const modelRequests: Array<Record<string, unknown>> = []
  const asset = { id: release.sha256('cover'), name: 'album-cover.jpg', mime: 'image/jpeg', path: 'private/key', credit: 'Photo Agency', size: 100, image: true }
  const source = {
    id: sourceId, raw_text: options.material ?? '서울 기반 Fixture artist 김은비와 제공된 싱글 자료', source_memo: 'Gmail press',
    source_url: null, source_date: null, mode: 'article',
    status: options.generated ? 'generated' : 'pending',
    generated_article_id: options.generated ? 'existing-article' : null,
    press_metadata: { provider: 'PR Agency', embargoUntil: null, embargoKnown: true, assets: [asset], messageIds: ['m1'], errors: options.errors ?? [] },
  }
  const supabase = {
    from: (table: string) => {
      const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: table === 'text_sources' ? source : null, error: null }) }
      return query
    },
    rpc: async (name: string, payload: Record<string, unknown>) => {
      assert.equal(name, 'save_press_draft')
      draftWrites.push(payload.draft as Record<string, unknown>)
      return { data: 'new-article', error: null }
    },
  }
  const exported = {} as typeof import('../lib/jobs/generate-from-text-source')
  const deps: Record<string, unknown> = {
    '@/lib/supabase-admin': { supabaseAdmin: supabase }, '@/lib/prompts': prompts,
    '@/lib/taxonomy': taxonomy, '@/lib/display-names.json': displayNames,
    '@anthropic-ai/sdk': class {}, '../article-blocks': blocks, '../press-release': release,
    '../press-editorial': editorial, '../article-names': names,
    '../article-grounding': grounding, '../country-generation': countryGeneration, '../edm-entities-v2.json': entityDict,
    '../entity-surface-policy.json': entitySurfacePolicy,
  }
  runInNewContext(compiled, {
    exports: exported, require: (name: string) => { assert.ok(name in deps, name); return deps[name] },
    process: { env: { OLLAMA_MODEL: 'fixture-local', OLLAMA_PRESS_MODEL: options.pressModel } },
    AbortSignal,
    fetch: async (_url: string, request: RequestInit) => {
      modelRequests.push(JSON.parse(String(request.body)))
      const generated = { title: '김은비 신곡 발표', content: '김은비는 제공된 보도자료를 통해 신곡을 발표했다. 음악 작품에 관한 소개를 담은 한국어 기사 초안이다. 새 싱글에 관한 추가적인 정보를 제공된 문서에 근거하여 정리했다. 아티스트의 공식 소개에 따르면 해당 작품은 신곡이다.', category: '릴리즈', genre: 'house', slug: 'fixture-ferro', kpop: true, countries: [{ code: 'KR', evidence: '서울' }] }
      if (options.invalid) generated.content = '잘못된 응답'
      return { ok: true, json: async () => ({ response: JSON.stringify(generated) }) }
    },
  })
  return { exported, draftWrites, modelRequests }
}

test('Text Source press branch uses local model, preserves provided credit and saves Editorial blocks and tags', async () => {
  const h = harness()
  const result = await h.exported.generateFromTextSource(sourceId)
  assert.equal(result.article?.id, 'new-article')
  assert.equal(h.modelRequests.length, 1)
  assert.equal(h.modelRequests[0].model, 'fixture-local')
  assert.equal(h.modelRequests[0].system, editorial.pressEditorialSystem('싱글 발표'))
  assert.match(String(h.modelRequests[0].prompt), /writtenKst.*\d{4}-\d{2}-\d{2}/)
  assert.doesNotMatch(String(h.modelRequests[0].prompt), /<가상_예시>/)
  assert.equal(h.draftWrites.length, 1)
  const draft = JSON.parse(JSON.stringify(h.draftWrites[0]))
  assert.deepEqual(draft.tags, ['kpop', 'country-kr'])
  assert.equal(draft.category, '릴리즈')
  assert.match(draft.image_url, /^https:\/\/press\.invalid\//)
  assert.match(draft.content, /자료 제공 · PR Agency/)
  assert.match(draft.content, /대표 이미지 제공 · Photo Agency/)
  assert.equal(draft.press_review.rightsConfirmed, false)
})

test('generated source is never rewritten and extraction errors skip the local model', async () => {
  const existing = harness({ generated: true })
  assert.equal((await existing.exported.generateFromTextSource(sourceId)).article?.id, 'existing-article')
  assert.equal(existing.modelRequests.length, 0)
  assert.equal(existing.draftWrites.length, 0)
  const failed = harness({ errors: ['PDF parsing failure'] })
  await assert.rejects(failed.exported.generateFromTextSource(sourceId), /첨부파일 처리 실패/)
  assert.equal(failed.modelRequests.length, 0)
})

test('an invalid call does not trigger a second model request or any write for press drafts', async () => {
  const h = harness({ invalid: true })
  await assert.rejects(h.exported.generateFromTextSource(sourceId), /보도자료 기사 생성 또는 검증 실패/)
  assert.equal(h.modelRequests.length, 1)
  assert.equal(h.draftWrites.length, 0)
})

test('press-specific model and round 3 editorial example keep source-scoped writing rules', async () => {
  const material = '서울 Solomun 싱글 발매'
  const h = harness({ material, pressModel: 'fixture-press' })
  await h.exported.generateFromTextSource(sourceId)
  assert.equal(h.modelRequests.length, 1)
  const [request] = h.modelRequests
  assert.equal(request.model, 'fixture-press')
  assert.equal(request.system, editorial.pressEditorialSystem(material))
  assert.match(String(request.prompt), /Solomun → 솔로문/)
  assert.doesNotMatch(String(request.prompt), /Mau P →/)
  assert.equal(h.draftWrites.length, 1)
})
