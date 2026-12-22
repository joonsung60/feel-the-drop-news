import assert from 'node:assert/strict'
import test from 'node:test'

test('related and category-latest selections share one ordered hydration', async (t) => {
  const testEnv = {
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:18419',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture-only',
  }
  for (const [name, value] of Object.entries(testEnv)) {
    const originalValue = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (originalValue === undefined) delete process.env[name]
      else process.env[name] = originalValue
    })
  }
  function row(id: string, genre: string, tags: string[], category = '뉴스') {
    return { id, slug: id, genre, category, tags, content: '', published_at: '2026-12-01', cover_image_mode: 'none' }
  }
  const rows = [
    row('self', '테크노', ['a', 'b']), row('tag', 'house', ['a', 'b']),
    row('genre', 'techno', []), row('both', 'techno', ['a']),
    row('both', 'techno', ['a']), row('more', '테크노', ['a', 'b'], '특집'),
    row('latest', 'ambient', []), row('another', '트랜스', []),
    row('earlier', 'ambient', [], 'news'),
    row('dnb', 'D&B', [], '릴리즈'),
  ]
  const fixture = [{ ...row('undated', 'techno', []), published_at: null }, ...rows]
  const original = globalThis.fetch
  const queries: URL[] = []
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    queries.push(url)
    assert.equal(url.searchParams.get('published'), 'eq.true')
    const ids = url.searchParams.get('id')
    const data = ids ? fixture.filter(row => ids.slice(4, -1).split(',').includes(row.id)).reverse() : fixture
    return Response.json(data)
  }
  try {
    const { loadArticleRecommendations } = await import('@/lib/articles')
    const result = await loadArticleRecommendations(rows[0])
    assert.equal(result.error, null)
    assert.deepEqual(result.related.map(({ article, reason }) => [article.id, reason]),
      [['more', '테크노'], ['both', '테크노'], ['genre', '테크노']])
    assert.deepEqual(result.latest.map(article => article.id), ['tag', 'latest', 'another'])
    assert.equal(queries.length, 2)
    assert.ok(!queries[0].searchParams.get('select')?.includes('content'))
    assert.equal(queries[1].searchParams.get('id'), 'in.(more,both,genre,tag,latest,another)')

    const subgenre = await loadArticleRecommendations({ id: 'subject', genre: 'ambient', category: null, tags: ['b'] })
    assert.deepEqual(subgenre.related.map(({ article }) => article.id), ['latest', 'earlier', 'self'])
    assert.equal(subgenre.related[2].reason, 'b')
    assert.deepEqual(subgenre.latest, [])
    const drumAndBass = await loadArticleRecommendations({ id: 'subject', genre: '드럼 앤 베이스', category: null })
    assert.deepEqual(drumAndBass.related.map(({ article }) => article.id), ['dnb'])
  } finally {
    globalThis.fetch = original
  }
})
