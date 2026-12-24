import test from 'node:test'
import assert from 'node:assert/strict'

test('country hub shares sidebar order, excludes drafts, keeps multi-country stories and limits lists', async t => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://hub-test.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-only'
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const countries = ['us', 'jp', 'de', 'gb', 'fr', 'au', 'th', 'mx', 'ca', 'it', 'nz', 'se']
  const rows = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), title: '기사 ' + i, content: '', cluster_id: null, published: i !== 1,
    published_at: i ? '2026-01-0' + (7 - i) : null,
    tags: ['country-us', 'country-kr', 'country-kr', 'kpop', ...(i === 2 ? countries.map(c => 'country-' + c) : [])],
  }))
  let queries = 0
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'hub-test.supabase.co')
    assert.equal(url.searchParams.get('published'), 'eq.true')
    queries++
    const ids = url.searchParams.get('id')?.slice(4, -1).split(',')
    const data = rows.filter(row => row.published && (!ids || ids.includes(row.id)))
    return Response.json(ids ? data.reverse() : data)
  }
  const { loadCountryHub, loadCountryNews } = await import('../lib/articles')
  const hub = await loadCountryHub()
  assert.equal(queries, 3)
  assert.equal(hub.korea.count, 5)
  assert.deepEqual(hub.korea.articles.map(x => x.id), ['2', '3', '4'])
  assert.equal(hub.overseas.length, 9)
  assert.deepEqual(hub.overseas[0].articles.map(x => x.id), ['2', '3', '4'])
  assert.equal(hub.overseas[1].articles.length, 1)
  const codes = hub.overseas.map(x => x.code)
  assert.deepEqual(codes, (await loadCountryNews()).slice(1).map(x => x.code))
  assert.deepEqual([...codes, ...hub.others.map(x => x.code)].sort(), countries.sort())
  const names = hub.others.map(x => x.name)
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'ko')))
  rows.length = 0
  const empty = await loadCountryHub()
  assert.equal(empty.korea.count, 0)
  assert.deepEqual(empty.overseas, [])
  assert.deepEqual(empty.others, [])
})
