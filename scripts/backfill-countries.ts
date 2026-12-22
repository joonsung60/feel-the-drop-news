// node --env-file=.env.local worker/node_modules/tsx/dist/cli.mjs scripts/backfill-countries.ts [--limit 30] [--id UUID] [--apply]
import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { supabaseAdmin as db } from '../lib/supabase-admin'
import { COUNTRY_RULES, countrySchema, countryTags, geographicSource, publishedBody } from '../lib/country-generation'
import { articleCountries } from '../lib/countries'
import { requestWithExplicitTimeout } from '../lib/long-running-http'

const { values } = parseArgs({ options: {
  apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
  limit: { type: 'string' }, id: { type: 'string', multiple: true },
} })
if (values.apply && values['dry-run']) throw new Error('실행 모드는 하나만 지정하세요.')
const limit = Number(values.limit ?? Number.MAX_SAFE_INTEGER)
if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit은 양의 정수여야 합니다.')
const model = process.env.OLLAMA_GENERATE_MODEL || process.env.OLLAMA_MODEL
if (!model) throw new Error('OLLAMA_GENERATE_MODEL 또는 OLLAMA_MODEL이 필요합니다.')
const endpoint = process.env.OLLAMA_BASE_URL || 'http://localhost:11434'
const directory = 'logs/country-backfill'
const system = COUNTRY_RULES + '\n발행 기사가 주제다. 연결 원문은 발행 기사의 핵심 인물·작품·사건에 대한 정보만 보충한다. 다른 작품과 과거 공연 소개, 발행 언어는 제외한다. 국적 소개만 있는 협업자의 나라는 제외한다. 각 국가가 기사 주제와 직접 맺는 관계를 먼저 확인한다. JSON 객체 {"countries": [...]}만 반환한다.'

type Article = {
  id: string
  title: string
  content: string | null
  cluster_id: string | null
  updated_at: string | null
  tags: string[] | null
}

async function sources(article: Article) {
  const url = article.content?.match(/\[원문 보기\]\((https?:\/\/[^)]+)\)/)?.[1]
  const evidence: string[] = []
  if (article.cluster_id || url) {
    const query = db.from('raw_articles').select('title,content')
    if (article.cluster_id) {
      const { data } = await db.from('cluster_articles').select('raw_article_id')
        .eq('cluster_id', article.cluster_id).order('raw_article_id').limit(8).throwOnError()
      if (data.length) query.in('id', data.map(row => row.raw_article_id))
      else if (url) query.eq('url', url)
      else return evidence
    } else query.eq('url', url!)
    const { data } = await query.order('id').limit(8).throwOnError()
    for (const raw of data) {
      const content = geographicSource(raw.content ?? '')
      if (content) evidence.push([raw.title, content].join('\n'))
    }
  }
  if (!article.cluster_id) {
    const [texts, images] = await Promise.all([
      db.from('text_sources').select('raw_text').eq('generated_article_id', article.id).throwOnError(),
      db.from('image_sources').select('extracted_text').eq('generated_article_id', article.id).throwOnError(),
    ])
    for (const row of texts.data) if (row.raw_text) evidence.push(row.raw_text.slice(0, 6000))
    for (const row of images.data) if (row.extracted_text) evidence.push(row.extracted_text.slice(0, 6000))
  }
  return evidence
}

async function classify(input: string) {
  const response = await requestWithExplicitTimeout(endpoint + '/api/generate', {
    method: 'POST', timeoutMs: 600_000, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, system, prompt: input, stream: false, think: false,
      format: { type: 'object', properties: { countries: countrySchema }, required: ['countries'] },
      options: { temperature: 0, num_ctx: 16384, num_predict: 1024 },
    }),
  })
  if (!response.ok) throw new Error('Ollama HTTP ' + response.status)
  const { countries } = JSON.parse((await response.json()).response)
  if (!Array.isArray(countries)) throw new Error('국가 배열 누락')
  const tags = countryTags(countries, input)
  if (!values.apply) console.log('판별 근거', countries.map((item: { code: string; evidence: string }) =>
    [item.code, String(item.evidence).slice(0, 60)]))
  if (countries.length && !tags.length) console.warn('원문과 일치하는 지명이 없어 태그 생략')
  return tags
}

async function processArticle(article: Article) {
  const raw = await sources(article)
  const input = ['[발행 기사]', article.title, publishedBody(article.content ?? '').slice(0, 7000),
    ...raw.map(text => '[보충 원문]\n' + text)].join('\n\n---\n\n').slice(0, 18000)
  // Cache only the decision. Refresh the live tags and compare them again at write time.
  const key = createHash('sha256').update(JSON.stringify([model, system, article.id, input])).digest('hex')
  const path = directory + '/' + key + '.json'
  const cached = existsSync(path)
  const tags: string[] = cached ? JSON.parse(readFileSync(path, 'utf8')) : await classify(input)
  if (!Array.isArray(tags) || articleCountries(tags).length !== tags.length) throw new Error('잘못된 체크포인트')
  if (!cached) {
    const temp = path + '.' + process.pid
    writeFileSync(temp, JSON.stringify(tags), { mode: 0o600 })
    renameSync(temp, path)
  }
  const existing = article.tags ?? []
  const added = tags.filter(tag => !existing.includes(tag))
  const merged = [...existing, ...added]
  if (merged.length > 20) throw new Error('태그 20개 초과')
  if (values.apply && added.length) {
    let query = db.from('articles').update({ tags: merged }).eq('id', article.id).eq('published', true)
    query = article.tags === null ? query.is('tags', null) : query.eq('tags', '{' + existing.join(',') + '}')
    query = article.updated_at === null ? query.is('updated_at', null) : query.eq('updated_at', article.updated_at)
    const { data } = await query.select('id').maybeSingle().throwOnError()
    if (!data) throw new Error('발행 상태나 기사 변경 감지, 재실행 필요')
  }
  console.log(JSON.stringify({ id: article.id, sources: raw.length, existing, added, cached }))
  return added.length > 0
}

async function main() {
  mkdirSync(directory, { recursive: true })
  let cursor = ''
  let processed = 0
  let changed = 0
  let failed = 0
  while (processed < limit) {
    let query = db.from('articles').select('id,title,content,cluster_id,updated_at,tags')
      .eq('published', true).order('id').limit(Math.min(50, limit - processed))
    if (cursor) query = query.gt('id', cursor)
    if (values.id) query = query.in('id', values.id)
    const { data } = await query.throwOnError()
    if (!data.length) break
    for (const article of data) {
      cursor = article.id
      processed++
      try {
        if (await processArticle(article)) changed++
      } catch (error) {
        failed++
        console.error(article.id, error instanceof Error ? error.message : '조회 또는 저장 실패')
      }
    }
  }
  console.log({ mode: values.apply ? 'apply' : 'dry-run', processed, changed, failed })
  if (failed) process.exitCode = 1
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
