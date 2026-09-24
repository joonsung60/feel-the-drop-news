import assert from 'node:assert/strict'
import test from 'node:test'

test('KPOP archive intersects existing categories, paginates and excludes drafts', async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://tags-test.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-key'
  const rows = [
    { id: '1', category: '릴리즈', genre: 'house', tags: ['kpop'], published: true },
    { id: '2', category: '뉴스', genre: 'edm', tags: ['kpop'], published: true },
    { id: '3', category: '릴리즈', genre: 'house', tags: [], published: true },
    { id: '4', category: '뉴스', genre: 'edm', tags: ['kpop'], published: false },
  ].map(row => ({ ...row, slug: row.id, title: '기사 제목', content: '', content_blocks: null,
    cluster_id: null, image_url: null, cover_image_mode: 'none', published_at: '2026-09-24T00:00:00Z' }))
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'tags-test.supabase.co')
    assert.equal(url.searchParams.get('published'), 'eq.true')
    const ids = url.searchParams.get('id')
    const data = rows.filter(row => row.published && (!ids || ids.slice(4, -1).split(',').includes(row.id)))
    return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const { loadArchivePage, loadArchivePageParams, loadPublishedArticles } = await import('@/lib/articles')
    const first = await loadArchivePage({ tag: 'kpop', page: 1, pageSize: 1 })
    assert.equal(first.error, null)
    assert.equal(first.totalItems, 2)
    assert.equal(first.totalPages, 2)
    assert.deepEqual(first.articles.map(row => row.id), ['1'])
    assert.deepEqual(first.articles[0].tags, ['kpop'])
    assert.deepEqual((await loadArchivePage({ tag: 'kpop', page: 2, pageSize: 1 })).articles.map(row => row.id), ['2'])
    assert.deepEqual(await loadArchivePageParams({ tag: 'kpop', pageSize: 1 }), [2])
    assert.deepEqual((await loadArchivePage({ category: 'release', page: 1 })).articles.map(row => row.id), ['1', '3'])
    assert.deepEqual((await loadArchivePage({ tag: 'kpop', category: 'release', page: 1 })).articles.map(row => row.id), ['1'])
    assert.deepEqual((await loadPublishedArticles({ tag: 'kpop' })).articles.map(row => row.id), ['1', '2'])
    assert.equal((await loadArchivePage({ tag: 'unknown', page: 1 })).totalItems, 0)
    const route = await import('@/app/kpop-edm/page/[page]/page')
    assert.deepEqual(await route.generateStaticParams(), [{ page: '2' }])
    await assert.rejects(route.default({ params: Promise.resolve({ page: '2' }) }), /NEXT_HTTP_ERROR_FALLBACK;404/)
    await assert.rejects(route.default({ params: Promise.resolve({ page: '-1' }) }), /NEXT_HTTP_ERROR_FALLBACK;404/)
  } finally {
    globalThis.fetch = original
  }
})
