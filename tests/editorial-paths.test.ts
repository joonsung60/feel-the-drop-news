import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as extraction from '../lib/article-extraction'
import * as grounding from '../lib/article-grounding'
import * as names from '../lib/article-names'
import * as countries from '../lib/country-generation'
import * as evidence from '../lib/jobs/editorial-evidence'
import * as terms from '../lib/jobs/editorial-terms'
import * as corrections from '../lib/jobs/entity-display-name'
import * as prompts from '../lib/prompts'
import * as taxonomy from '../lib/taxonomy'
import displayNames from '../lib/display-names.json'
import dictionary from '../lib/edm-entities-v2.json'
import policy from '../lib/entity-surface-policy.json'
import glossary from '../lib/editorial-terms.json'

const raw = {
  title: 'Solomun in Seoul',
  content: 'The artist shared details about the project in a conversation about the festival. '.repeat(23),
  source_id: null, published_at: null, url: 'https://fixture.invalid/original',
}

// Only these in-memory adapters are visible to the compiled jobs. No live SDK,
// environment, HTTP client, queue or database is used.
function job(name: string) {
  const requests: { model: string; prompt: string; system: string }[] = []
  const writes: Record<string, unknown>[] = []
  const from = (table: string) => {
    const query = {
      select: () => query,
      eq: () => table === 'cluster_articles' ? { data: [{ raw_article_id: 'fixture' }] } : query,
      in: () => ({ data: [raw] }),
      maybeSingle: () => ({ data: table === 'image_sources' ? { extracted_text: raw.title } : null }),
      single: () => ({ data: table === 'raw_articles' ? raw : writes[0] }),
      insert: (row: Record<string, unknown>) => { writes.push(row); return query },
      update: () => query,
    }
    return query
  }
  const respond = (_url: string, options: { body: string }) => {
    requests.push(JSON.parse(options.body))
    const response = JSON.stringify({
      title: 'Solomun 서울 공연 소식 발표', slug: 'fixture', category: '뉴스', genre: 'edm',
      content: name === 'generate-from-cluster' && requests.length === 1 ? 'Invalid English copy. '.repeat(12) : '서울 공연 소식과 축제 준비 과정을 인터뷰에서 소개했다. '.repeat(6),
      countries: [{ code: 'KR', evidence: 'Seoul' }],
    })
    return { ok: true, json: async () => ({ response }) }
  }
  const deps: Record<string, unknown> = {
    '@/lib/supabase-admin': { supabaseAdmin: { from } },
    '../article-names': names, '../country-generation': countries, '@/lib/prompts': prompts,
    '@/lib/taxonomy': taxonomy, '@/lib/article-extraction': extraction, '@/lib/article-grounding': grounding,
    '@/lib/jobs/editorial-terms': terms, '@/lib/jobs/entity-display-name': corrections,
    '@/lib/display-names.json': displayNames, '@/lib/editorial-terms.json': glossary,
    '@/lib/edm-entities-v2.json': dictionary, '@/lib/entity-surface-policy.json': policy,
    './editorial-evidence': { ...evidence, traceEditorialStages: async () => undefined },
    '@/lib/long-running-http': { requestWithExplicitTimeout: respond, formatErrorWithCause: String },
    '@anthropic-ai/sdk': class {
      messages = {
        create: (request: { model: string; system: string; messages: { content: string }[] }) => {
          requests.push({ ...request, prompt: request.messages[0].content })
          throw new Error('interview fixture stop')
        },
      }
    },
  }
  const compiled = ts.transpileModule(readFileSync('lib/jobs/' + name + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const api: Record<string, (input: string | string[]) => Promise<unknown>> = {}
  runInNewContext(compiled, {
    exports: api, URL, AbortSignal, fetch: respond,
    process: { env: { OLLAMA_MODEL: 'image-fixture', OLLAMA_GENERATE_MODEL: 'cluster-fixture' } },
    require: (id: string) => { assert.ok(id in deps, id); return deps[id] },
  })
  return { api, writes, requests }
}

test('cluster validates Korean, retries once with source naming rules, and saves a private draft', async () => {
  const { api, requests, writes } = job('generate-from-cluster')
  const results = await api.generateFromCluster(['cluster'])
  assert.equal(requests.length, 2, JSON.stringify(results))
  assert.match(requests[1].prompt, /한국어 비율이 낮습니다/)
  for (const request of requests) {
    assert.equal(request.model, 'cluster-fixture')
    assert.match(request.prompt, /Solomun → 솔로문/)
    assert.ok(request.prompt.includes(prompts.ARTICLE_NAME_REMINDER))
  }
  assert.equal(writes.length, 1, JSON.stringify(results))
  assert.equal(writes[0].published, false)
  assert.match(String(writes[0].content), /원문 보기/)
})

test('image generation keeps its model setting, extracted names and draft-only save', async () => {
  const { api, requests, writes } = job('generate-from-image-source')
  await api.generateFromImageSource('fixture')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'image-fixture')
  assert.match(requests[0].prompt, /Solomun → 솔로문/)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].published, false)
})

test('interview passes title-based naming hints to the translation prompt', async () => {
  const { api, requests, writes } = job('interview-translate')
  await assert.rejects(api.interviewTranslate('fixture'), /interview fixture stop/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].system, prompts.SYSTEM_PROMPT_B)
  assert.match(requests[0].prompt, /Solomun → 솔로문/)
  assert.doesNotMatch(requests[0].prompt, /Mau P →/)
  assert.equal(writes.length, 0)
})
