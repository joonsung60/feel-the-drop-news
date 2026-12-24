// Read-only batch preparation. No database mutation or deploy dependencies.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadEnvConfig } from '@next/env'
import { validateArticleBlockDocument } from '../../../lib/article-blocks'
import { validateArticleTags } from '../../../lib/article-tags'
import { saveEditorialArticle } from '../../../lib/editorial-article-service'

type Edit = { field: 'content' | 'title' | 'tags' | 'genre' | 'category'
  before: string | string[] | null; after: string | string[]; hold?: boolean }
type Item = { id: string; index: number; updated_at: string | null; title: string; edits: Edit[] }
type Article = { id: string; published: boolean; updated_at: string | null; title: string
  content: string; content_blocks: unknown; tags: string[] | null; category: string | null
  genre: string | null; slug: string | null; image_url: string | null; cover_image_path: string | null
  cover_image_mode: 'custom' | 'auto' | 'none'; show_cover_in_article: boolean }
const plan: Item[] = JSON.parse(readFileSync(new URL('./plan.json', import.meta.url), 'utf8'))

async function prepare(row: Article, item: Item) {
  assert(row.published && row.id === item.id && row.updated_at === item.updated_at && row.title === item.title,
    'Stale plan at ' + item.index)
  const next = structuredClone(row)
  const fields = new Set<keyof Article>()
  for (const { field, before, after, hold } of item.edits) {
    if (hold) continue
    fields.add(field)
    if (field === 'tags') {
      assert.deepEqual(next.tags ?? [], before)
      assert(Array.isArray(after) && validateArticleTags(after).ok)
      next.tags = after
    } else if (field === 'category' || field === 'genre') {
      assert.equal(next[field], before)
      assert(typeof after === 'string')
      next[field] = after
    } else {
      assert(typeof before === 'string' && typeof after === 'string' && before)
      assert.equal(next[field].split(before).length, 2, String(item.index))
      next[field] = next[field].replace(before, () => after)
      if (field === 'content' && next.content_blocks) {
        const doc = validateArticleBlockDocument(next.content_blocks)
        assert(doc.ok)
        let count = 0
        for (const block of doc.document.blocks) {
          if (block.type !== 'paragraph') continue
          for (const inline of block.content) {
            if (inline.type === 'text' && inline.text.includes(before)) {
              inline.text = inline.text.replace(before, () => after)
              count++
            }
          }
        }
        assert.equal(count, 1)
        fields.add('content_blocks')
      }
    }
  }
  if (fields.has('content_blocks')) {
    const doc = validateArticleBlockDocument(next.content_blocks)
    assert(doc.ok)
    await saveEditorialArticle({
      id: row.id, published: true, category: next.category, genre: next.genre, title: next.title,
      slug: row.slug, coverImageMode: row.cover_image_mode, imageUrl: row.image_url,
      coverImagePath: row.cover_image_path, showCoverInArticle: row.show_cover_in_article,
      contentBlocks: doc.document,
    }, {
      update: async payload => {
        assert.equal(payload.content, next.content)
        assert.deepEqual(payload.content_blocks, next.content_blocks)
        return { data: row.id, error: null }
      },
      triggerDeploy: async () => undefined,
    })
  }
  const patch = Object.fromEntries([...fields].map(k => [k, next[k]]))
  assert.deepEqual({ ...row, ...patch }, next)
  assert(next.content.length >= 80 && next.title.length >= 4)
  return patch
}

async function main() {
  loadEnvConfig(process.cwd())
  const { supabaseAdmin } = await import('../../../lib/supabase-admin')
  const batches = []
  for (let i = 0; i < plan.length; i += 40) {
    const jobs = plan.slice(i, i + 40)
    const { data, error } = await supabaseAdmin.from('articles')
      .select('id,updated_at,published,title,content,content_blocks,category,genre,slug,tags,image_url,cover_image_path,cover_image_mode,show_cover_in_article')
      .in('id', jobs.map(j => j.id)).eq('published', true)
    if (error) throw error
    for (const job of jobs) {
      const row = data.find(v => v.id === job.id)
      assert(row)
      const patch = await prepare(row, job)
      if (Object.keys(patch).length) batches.push({ id: job.id, expectedUpdatedAt: job.updated_at, patch })
    }
  }
  assert.equal(new Set(batches.map(b => b.id)).size, batches.length)
  console.error('dry-run', { reviewed: plan.length, patches: batches.length })
  if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(batches))
}
main().catch(error => { console.error(error.message?.slice(0, 180)); process.exitCode = 1 })
