import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import assert from 'node:assert/strict'
import { countryTags, geographicSource, parseArticleJson, publishedBody, removeUnsupportedLocalClaims, splitTranslation } from '../lib/country-generation'
import { articleCountries, countrySummary } from '../lib/countries'
import { buildArticleCardMessage } from '../lib/telegram-article-card'
import { SYSTEM_PROMPT_A } from '../lib/prompts'

test('country tags require a quoted source, preserve other tags, and tolerate malformed model metadata', () => {
  const evidence = 'Berlin-based producer plays in Seoul'
  const countries = [{ code: 'DE', evidence: 'Berlin' }, { code: 'kr', evidence: '서울' },
    { code: 'KR', evidence: 'Seoul' }, { code: 'DE', evidence: 'Berlin' },
    { code: 'ZZ', evidence: 'Berlin' }, { code: 'FR', evidence: 'Paris' }, null]
  const tags = countryTags(countries, evidence, ['kpop', 'archive'])
  assert.deepEqual(tags, ['kpop', 'archive', 'country-de', 'country-kr'])
  assert.deepEqual(countryTags(countries, evidence, tags), tags)
  assert.deepEqual(countryTags('DE', evidence), [])
  assert.deepEqual(countryTags(undefined, evidence, ['kpop']), ['kpop'])
  assert.deepEqual(countryTags([{ code: 'in', evidence: 'IN' }], 'Berlin'), [])
  assert.equal(countryTags(countries, evidence, Array.from({ length: 19 }, (_, i) => 'tag-' + i)).length, 20)
  assert.equal(countrySummary(tags), '독일, 대한민국')
  assert.deepEqual(articleCountries(['country-zz', 'country-gb', 'country-gb']), ['gb'])
  assert.match(SYSTEM_PROMPT_A, /원문에 없는 도시·국가·활동 거점/)
})

test('source noise and translation attribution cannot supply locations', () => {
  assert.deepEqual(parseArticleJson('{"title":"제목","content":"본문","countries":[{"code":'),
    { title: '제목', content: '본문' })
  assert.throws(() => parseArticleJson('{"title":"미완성'))
  assert.equal(geographicSource('Most Popular\n1\nBirmingham\n2\nBerlin'), '')
  assert.equal(geographicSource('Attention Required! | Cloudflare'), '')
  assert.equal(geographicSource('Berlin-based producer\nCheck out the track below.\nUK artist'), 'Berlin-based producer')
  assert.equal(publishedBody('본문\n\n*이 기사는 London 매체의 원문을 한국어로 재구성*'), '본문')
  assert.deepEqual(splitTranslation('제목\n본문\nCOUNTRIES: [{"code":"GB","evidence":"London"}]', 'London'),
    { content: '제목\n본문', tags: ['country-gb'] })
  assert.deepEqual(splitTranslation('제목\n본문\nCOUNTRIES: broken', ''), { content: '제목\n본문', tags: [] })
  assert.deepEqual(splitTranslation('기존 응답', ''), { content: '기존 응답', tags: [] })
})

test('local impact and reputation are not inferred from an event location', () => {
  const lead = '호주 멜버른에서 공연한다. 현지 프로듀서들이 참여한다.'
  const source = 'Local producers will perform in Melbourne, Australia.'
  const extra = ' 멜버른의 전자음악 씬을 활성화하는 데 기여할 것으로 기대된다. 호주 음악계에서 주목받고 있는 팀이다.'
  assert.equal(removeUnsupportedLocalClaims(lead + extra, source), lead)
  assert.equal(removeUnsupportedLocalClaims(lead + extra, source + ' Renowned for revitalizing the scene.'), lead + extra)
})

test('Telegram review shows multiple countries and retains original approval callback data', () => {
  const card = buildArticleCardMessage({ title: '공연', content: '본문', displayOrder: 1,
    tags: ['kpop', 'country-th', 'country-be'] }, 'daily_publish:run:1', 'daily_delete:run:1')
  assert.equal(card.text, '1. 공연\n국가 · 태국, 벨기에\n\n본문')
  assert.deepEqual(card.replyMarkup.inline_keyboard[0].map(button => button.callback_data),
    ['daily_publish:run:1', 'daily_delete:run:1'])
  assert.match(buildArticleCardMessage({ title: '신곡', content: '', tags: [] }, 'a', 'b').text, /국가 · 없음/)
})

test('published country archive groups multiple tags and renders valid static page boundaries', async t => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://country-test.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-only'
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const rows = Array.from({ length: 52 }, (_, i) => ({
    id: String(i), title: '기사 ' + i, slug: 'story-' + i, category: '릴리즈', genre: 'house', published: i < 51, content: '', cluster_id: null,
    tags: i === 0 ? ['country-kr', 'country-jp', 'kpop'] : ['country-kr'],
  }))
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'country-test.supabase.co')
    assert.equal(url.searchParams.get('published'), 'eq.true')
    const ids = url.searchParams.get('id')?.slice(4, -1).split(',')
    return Response.json(rows.filter(row => row.published && (!ids || ids.includes(row.id))))
  }
  const { loadArchivePage, loadCountryIndex } = await import('../lib/articles')
  const route = await import('../app/countries/[...path]/page')
  assert.deepEqual((await loadCountryIndex()).map(item => [item.code, item.count]), [['kr', 51], ['jp', 1]])
  assert.deepEqual(await route.generateStaticParams(), [
    { path: ['kr'] }, { path: ['kr', 'page', '2'] }, { path: ['jp'] },
  ])
  const directory = await import('../app/countries/page')
  const menu = renderToStaticMarkup(await directory.default())
  assert.match(menu, /href="\/countries\/kr\/?"/)
  assert.match(menu, /51건/)
  const second = renderToStaticMarkup(await route.default({ params: Promise.resolve({ path: ['kr', 'page', '2'] }) }))
  assert.match(second, /대한민국 기사 · 2페이지/)
  assert.match(second, /href="\/countries\/kr\/?"/)
  assert.match(second, /기사 50/)
  assert.doesNotMatch(second, /기사 51/)
  const archive = await loadArchivePage({ page: 2, tag: 'country-kr' })
  assert.equal(archive.totalItems, 51)
  assert.deepEqual(archive.articles.map(item => item.id), ['50'])
  assert.equal((await loadArchivePage({ page: 1, tag: 'country-jp', category: 'release' })).totalItems, 1)
  assert.equal((await loadArchivePage({ page: 1, tag: 'kpop' })).totalItems, 1)
  for (const path of [['kr', 'page', '1'], ['kr', 'page', '3'], ['zz'], ['KR'], ['empty']]) {
    await assert.rejects(route.default({ params: Promise.resolve({ path }) }), /NEXT_HTTP_ERROR_FALLBACK;404/)
  }
})
