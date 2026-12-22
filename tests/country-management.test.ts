import test from 'node:test'
import assert from 'node:assert/strict'
import { searchCountries } from '../lib/countries'
import { saveEditorialArticle } from '../lib/editorial-article-service'

test('country search accepts Korean names, aliases and ISO codes and excludes selected tags', () => {
  assert.deepEqual(searchCountries('대한민국', []), ['kr'])
  assert.deepEqual(searchCountries('한국', ['kr']), [])
  assert.deepEqual(searchCountries('호주', []), ['au'])
  assert.equal(searchCountries(' DE ', [])[0], 'de')
  assert.ok(searchCountries('United States', []).includes('us'))
  assert.deepEqual(searchCountries(' ', []), [])
})

test('draft and published saves accept removal of every country and preserve unrelated tags', async () => {
  for (const published of [false, true]) {
    for (const tags of [[], ['kpop', 'other'], ['kpop', 'other', 'country-kr', 'country-de']]) {
      let deploys = 0
      await saveEditorialArticle({
        id: 'sample', published, title: '기사', category: '뉴스', genre: null, tags, slug: null,
        coverImageMode: 'none', showCoverInArticle: false, imageUrl: null, coverImagePath: null,
        contentBlocks: { version: 1, blocks: [] },
      }, {
        update: async payload => {
          assert.deepEqual(payload.tags, tags)
          return { data: { id: 'sample' }, error: null }
        },
        triggerDeploy: async () => { deploys++ },
      })
      assert.equal(deploys, Number(published))
    }
  }
})

test('country sidebar pins Korea then ranks nine published countries and uses newest dated stories', async t => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://sidebar-test.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-only'
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const tags = ['us', 'jp', 'de', 'gb', 'fr', 'au', 'th', 'mx', 'ca', 'it'].map(c => 'country-' + c)
  const rows = [
    { id: '0', tags: ['country-us'], published_at: null },
    { id: '1', tags: ['country-us', 'country-us', 'country-kr'], published_at: '2026-01-02' },
    { id: '2', tags, published_at: '2026-01-01' },
  ]
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'sidebar-test.supabase.co')
    assert.equal(url.searchParams.get('published'), 'eq.true')
    return Response.json(rows)
  }
  const { loadCountryNews } = await import('../lib/articles')
  const news = await loadCountryNews()
  assert.equal(news.length, 10)
  assert.deepEqual(news.slice(0, 2).map(x => [x.code, x.count, x.latest?.id]), [['kr', 1, '1'], ['us', 3, '1']])
  assert.equal(news[2].code, 'de')
  rows.length = 0
  assert.deepEqual((await loadCountryNews()).map(x => [x.code, x.count]), [['kr', 0]])
})
