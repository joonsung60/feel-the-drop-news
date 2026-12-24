import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as release from '../lib/press-release'
import * as blocks from '../lib/article-blocks'
import * as media from '../lib/editorial-media'
import * as crypto from 'node:crypto'
import type { PressArticle } from '../lib/press-service'

const sourceCode = ts.transpileModule(readFileSync('lib/press-service.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVioAAAAASUVORK5CYII=', 'base64')
const id = 'ab101010-1212-4111-8111-121212121212'
const revision = '2026-12-21T01:00:00Z'

function harness(options: { embargo?: string; uploadFails?: boolean; publishFails?: boolean; feature?: boolean; missingInfo?: boolean } = {}) {
  const operations: string[] = []
  const asset = {
    name: 'cover.png', id: release.sha256(png), path: 'private/cover', mime: 'image/png',
    size: png.length, image: true, credit: 'Photographer',
  }
  let claim: string | null = null
  const article: PressArticle = {
    id, generation_key: 'press:ab202020-1212-4111-8111-121212121212',
    title: '보도자료 기사 제목', content: '한국어 기사 본문 '.repeat(10),
    content_blocks: blocks.importMarkdownDocument('한국어 기사 본문 '.repeat(10)),
    image_url: release.privateImageUrl(asset), cover_image_mode: 'custom', cover_image_path: null,
    published: false, created_at: revision, updated_at: revision, embargo_until: options.embargo ?? null,
    press_review: { provider: options.missingInfo ? '' : 'Agency', coverCredit: options.missingInfo ? '' : 'Photographer', embargoKnown: !options.missingInfo, rightsConfirmed: false },
    press_deploy_pending: false, category: '뉴스', genre: 'edm', tags: [], slug: 'fixture',
  }
  const metadata = { assets: [asset], errors: options.missingInfo ? ['fixture extraction error'] : [] }
  const mockDb = {
    from: (table: string) => {
      let update = false
      const query = {
        select: () => query, eq: () => query, update: () => { update = true; return query },
        maybeSingle: async () => ({ data: table === 'articles' ? { ...article, press_publish_claim: claim } : { press_metadata: metadata }, error: null }),
        then: (resolve: (result: unknown) => unknown) => { if (update) operations.push('deploy-recorded'); return resolve({ error: null }) },
      }
      return query
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'claim_press_deploy') {
        operations.push('deploy-claim')
        return { data: revision, error: null }
      }
      if (name === 'claim_press_publication') {
        claim = args.claim as string
        operations.push('claim')
        return { data: true, error: null }
      }
      if (name === 'publish_press_article') {
        operations.push('publish')
        assert.equal(args.claim, claim)
        assert.equal(args.make_feature, options.feature ?? true)
        assert.match(String(args.final_image_url), /^https:\/\/media.example\//)
        assert.doesNotMatch(JSON.stringify(args.final_blocks), /press\.invalid/)
        if (options.publishFails) return { error: { message: 'fixture failure' } }
        article.published = true
        article.press_deploy_pending = true
        claim = null
        return { error: null }
      }
      assert.equal(name, 'release_press_publication')
      operations.push('release')
      claim = null
      return { data: true, error: null }
    },
    storage: {
      from: (bucket: string) => ({
        download: async (path: string) => {
          assert.equal(bucket, release.PRESS_BUCKET)
          assert.equal(path, asset.path)
          operations.push('private-download')
          return { data: new Blob([png]), error: null }
        },
        upload: async (path: string) => {
          assert.equal(bucket, media.EDITORIAL_MEDIA_BUCKET)
          assert.ok(media.isManagedEditorialPath(path))
          operations.push('public-upload')
          return { error: options.uploadFails ? { message: 'fixture failure' } : null }
        },
        getPublicUrl: (path: string) => ({ data: { publicUrl: 'https://media.example/' + path } }),
      }),
    },
  }
  const deps: Record<string, unknown> = {
    './supabase-admin': { supabaseAdmin: mockDb }, './article-blocks': blocks,
    './editorial-media': media, './press-release': release, 'node:crypto': crypto,
    './deploy-hook': { triggerDeployHook: async () => { operations.push('deploy'); return { success: true } } },
    './editorial-media-cleanup': { cleanupUnreferencedEditorialMedia: async () => { operations.push('cleanup') } },
  }
  const exported = {} as typeof import('../lib/press-service')
  runInNewContext(sourceCode, { exports: exported, require: (name: string) => {
    assert.ok(name in deps, 'unexpected dependency ' + name)
    return deps[name]
  } })
  return { service: exported, operations, article }
}

test('approved Telegram revision promotes only selected assets and publishes Feature before one deploy', async () => {
  const { service, operations } = harness()
  await service.publishPressRelease(id, release.pressRevision(revision), true)
  assert.deepEqual(operations, ['claim', 'private-download', 'public-upload', 'publish', 'deploy-claim', 'deploy', 'deploy-recorded'])
})

test('ordinary press approval does not request a Feature', async () => {
  const { service, operations } = harness({ feature: false })
  await service.publishPressRelease(id, release.pressRevision(revision), false)
  assert.ok(operations.includes('publish'))
})

test('stale approval stops before any storage or publish work', async () => {
  const stale = harness()
  await assert.rejects(stale.service.publishPressRelease(id, release.pressRevision(null), true), /변경/)
  assert.deepEqual(stale.operations, [])
})

test('editor approval permits missing source, credits, rights record, future or unknown embargo and short valid text', async () => {
  for (const embargo of [undefined, '2099-01-01T00:00:00Z']) {
    const h = harness({ embargo, missingInfo: true, feature: false })
    h.article.content_blocks = blocks.importMarkdownDocument('짧은 기사')
    h.article.content_blocks.blocks.push({ type: 'image', src: h.article.image_url!, alt: 'provided image' })
    const review = { ...h.article.press_review }
    const result = await h.service.publishPressRelease(id, release.pressRevision(revision), false)
    assert.equal(result.published, true)
    assert.ok(h.operations.includes('publish'))
    assert.deepEqual(h.article.press_review, review)
  }
})

test('technical validation still rejects invalid blocks and unregistered images', async () => {
  const invalid = harness()
  invalid.article.content_blocks = { version: 1, blocks: [{ type: 'paragraph', content: 'bad' }] } as never
  await assert.rejects(invalid.service.publishPressRelease(id, release.pressRevision(revision), true), /형식/)
  assert.deepEqual(invalid.operations, [])
  const unknown = harness()
  unknown.article.image_url = 'https://press.invalid/' + 'a'.repeat(64)
  await assert.rejects(unknown.service.publishPressRelease(id, release.pressRevision(revision), true), /이미지/)
  assert.deepEqual(unknown.operations, [])
})

test('failed promotion or database write preserves draft, releases claim and skips deploy', async () => {
  const upload = harness({ uploadFails: true })
  await assert.rejects(upload.service.publishPressRelease(id, release.pressRevision(revision), true), /공개 전환 실패/)
  assert.deepEqual(upload.operations, ['claim', 'private-download', 'public-upload', 'release'])
  assert.equal(upload.article.published, false)
  const db = harness({ publishFails: true })
  await assert.rejects(db.service.publishPressRelease(id, release.pressRevision(revision), true), /발행 조건/)
  assert.deepEqual(db.operations, ['claim', 'private-download', 'public-upload', 'publish', 'cleanup', 'release'])
  assert.equal(db.article.published, false)
})
