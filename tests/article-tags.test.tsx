import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArticleBadges } from '@/components/ArticleBadges'
import { ArticleCard } from '@/components/ArticleCard'
import { validateArticleTags } from '@/lib/article-tags'
import { validateEditorialArticleInput } from '@/lib/editorial-article-input'
import { saveEditorialArticle } from '@/lib/editorial-article-service'

const input = {
  title: 'KPOP 리믹스 발매', category: '릴리즈', genre: 'house',
  slug: null, coverImageMode: 'none' as const, showCoverInArticle: false,
  imageUrl: null, coverImagePath: null,
  contentBlocks: { version: 1 as const, blocks: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: '본문' }] }] },
}

test('KPOP and category render as separate badges, including without an image', () => {
  const html = renderToStaticMarkup(<ArticleCard article={{
    id: '1', slug: null, title: input.title, content: '', content_blocks: null,
    published_at: null, cluster_id: null, article_image_url: null, imageUrl: null,
    category: '릴리즈', genre: 'house', tags: ['kpop'],
  }} />)
  assert.match(html, /<span[^>]*>릴리즈<\/span><span[^>]*>KPOP<\/span>/)
  assert.match(html, /absolute top-2 left-2/)
  assert.doesNotMatch(html, /릴리즈\s*\|/)
  assert.doesNotMatch(renderToStaticMarkup(<ArticleBadges category="뉴스" tags={[]} />), /KPOP/)
})

test('editor tags validate, deduplicate and never replace category or genre', () => {
  const result = validateEditorialArticleInput({ ...input, tags: ['kpop', 'kpop'] })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.input.tags, ['kpop'])
  assert.equal(result.input.category, '릴리즈')
  assert.equal(result.input.genre, 'house')
  for (const tags of [null, 'kpop', [null], ['KPOP'], ['kpop,news'], ['x'.repeat(41)]]) {
    assert.equal(validateArticleTags(tags).ok, false)
  }
})

test('saving omitted tags preserves them; explicit empty tags removes classification', async () => {
  for (const tags of [undefined, [], ['kpop', 'archive']]) {
    let payload: Record<string, unknown> = {}
    await saveEditorialArticle({ ...input, ...(tags ? { tags } : {}), id: 'draft', published: false }, {
      update: async value => { payload = value; return { data: { id: 'draft' }, error: null } },
      triggerDeploy: async () => assert.fail('Draft must not trigger deployment'),
    })
    assert.equal(payload.category, '릴리즈')
    assert.equal(payload.genre, 'house')
    if (tags === undefined) assert.equal('tags' in payload, false)
    else assert.deepEqual(payload.tags, tags)
  }
})
