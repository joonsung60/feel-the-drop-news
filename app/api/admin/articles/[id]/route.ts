import { NextRequest, NextResponse } from 'next/server'
import { authorizeAdminRequest } from '@/lib/admin-api-auth'
import { validateEditorialArticleInput } from '@/lib/editorial-article-input'
import { legacyContentToBlockDocument, validateArticleBlockDocument } from '@/lib/article-blocks'
import { collectManagedEditorialPaths } from '@/lib/editorial-media'
import { cleanupUnreferencedEditorialMedia } from '@/lib/editorial-media-cleanup'
import { extractFirstMarkdownImage } from '@/lib/article-body'
import { loadClusterImageUrl } from '@/lib/articles'
import { resolveArticleCoverImage } from '@/lib/article-cover'
import { saveEditorialArticle } from '@/lib/editorial-article-service'
import { triggerDeployHook } from '@/lib/deploy-hook'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'
import { isPressKey, pressAttribution, selectedPressAssets } from '@/lib/press-release'
import { loadPressArticle, parsePressReview } from '@/lib/press-service'
import { projectBlocksToContent } from '@/lib/article-blocks'

const ARTICLE_SELECT =
  'id, title, content, content_blocks, published, published_at, created_at, updated_at, cluster_id, image_url, cover_image_mode, cover_image_path, show_cover_in_article, slug, category, genre, tags, series_id, series_episode, feature_series(name), generation_key, embargo_until, press_review'

async function loadArticle(id: string) {
  return supabase.from('articles').select(ARTICLE_SELECT).eq('id', id).maybeSingle()
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authorization = await authorizeAdminRequest(request)
  if (!authorization.ok) return authorization.response
  const { id } = await params
  const { data, error } = await loadArticle(id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: '기사를 찾을 수 없습니다.' }, { status: 404 })
  const storedDocument = validateArticleBlockDocument(data.content_blocks)
  const clusterImageUrl = data.cover_image_mode === 'none' || data.cover_image_mode === 'custom'
    ? null : await loadClusterImageUrl(data.cluster_id)
  return NextResponse.json({
    article: data,
    leadingImageUrl: resolveArticleCoverImage({
      mode: data.cover_image_mode,
      articleImageUrl: data.image_url,
      clusterImageUrl,
      inlineImageUrl: extractFirstMarkdownImage(data.content),
    }),
    contentBlocks: storedDocument.ok
      ? storedDocument.document
      : legacyContentToBlockDocument(data.content),
  })
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authorization = await authorizeAdminRequest(request)
  if (!authorization.ok) return authorization.response
  const { id } = await params
  const body = await request.json().catch(() => null)
  const existing = await loadArticle(id)
  if (existing.error) return NextResponse.json({ error: existing.error.message }, { status: 500 })
  if (!existing.data) return NextResponse.json({ error: '기사를 찾을 수 없습니다.' }, { status: 404 })
  const pressDraft = isPressKey(existing.data.generation_key) && !existing.data.published
  const input = pressDraft && body && typeof body === 'object' && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body).filter(([key]) => !['pressReview', 'embargoUntil'].includes(key)))
    : body
  const validated = validateEditorialArticleInput(input)
  if (!validated.ok) return NextResponse.json({ error: validated.error }, { status: 400 })
  if (existing.data.published && validated.input.slug !== existing.data.slug) {
    return NextResponse.json({ error: '게시된 기사의 slug는 Editorial Editor에서 변경할 수 없습니다.', code: 'PUBLISHED_SLUG_IMMUTABLE' }, { status: 409 })
  }
  if (validated.input.slug && validated.input.slug !== existing.data.slug) {
    const { data: duplicate, error: duplicateError } = await supabase.from('articles')
      .select('id').eq('slug', validated.input.slug).neq('id', id).maybeSingle()
    if (duplicateError) return NextResponse.json({ error: duplicateError.message }, { status: 500 })
    if (duplicate) return NextResponse.json({ error: '이미 사용 중인 slug입니다.', code: 'SLUG_CONFLICT' }, { status: 409 })
  }

  if (pressDraft) {
    const expectedUpdatedAt = existing.data.updated_at
    const review = parsePressReview(body?.pressReview)
    const embargo = body?.embargoUntil
    if (!review || (embargo !== null && (typeof embargo !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/.test(embargo) || !Number.isFinite(Date.parse(embargo))))) {
      return NextResponse.json({ error: '보도자료 메타데이터 또는 엠바고 시각 형식이 올바르지 않습니다.' }, { status: 400 })
    }
    try {
      const loaded = await loadPressArticle(id)
      if (!loaded) return NextResponse.json({ error: '보도자료 자료 없음' }, { status: 404 })
      const cover = validated.input.coverImageMode === 'none' ? null : validated.input.imageUrl
      if (validated.input.coverImageMode === 'auto' || validated.input.coverImagePath) throw new Error('보도자료 이미지는 비공개 자료에서 선택하세요.')
      selectedPressAssets(validated.input.contentBlocks, cover, loaded.metadata)
      const finalReview = { ...review, coverCredit: cover ? review.coverCredit : '' }
      const blocks = pressAttribution(validated.input.contentBlocks, finalReview)
      const updated = await saveEditorialArticle({ ...validated.input, contentBlocks: blocks, imageUrl: cover, id, published: false }, {
        update: async payload => {
          let query = supabase.from('articles').update({ ...payload, press_review: finalReview, embargo_until: embargo, content: projectBlocksToContent(blocks) })
            .eq('id', id).eq('published', false).is('press_publish_claim', null)
          query = expectedUpdatedAt === null ? query.is('updated_at', null) : query.eq('updated_at', expectedUpdatedAt)
          const { data, error } = await query.select(ARTICLE_SELECT).maybeSingle()
          return { data, error: error?.message ?? (!data ? '기사 내용이 변경되었습니다. 다시 열어 주세요.' : null) }
        },
        triggerDeploy: triggerDeployHook,
      })
      if (updated.error) return NextResponse.json({ error: updated.error }, { status: 409 })
      return NextResponse.json({ article: updated.data })
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : '보도자료 저장 실패' }, { status: 400 })
    }
  }

  const result = await saveEditorialArticle(
    { ...validated.input, id, published: Boolean(existing.data.published) },
    {
      update: async (payload) => {
        const { data, error } = await supabase.from('articles').update(payload)
          .eq('id', id).select(ARTICLE_SELECT).maybeSingle()
        return { data, error: error?.message ?? null }
      },
      triggerDeploy: triggerDeployHook,
    }
  )
  if (result.error?.includes('articles_series_episode_unique')) {
    return NextResponse.json({ error: '이 연재에서 이미 사용 중인 회차입니다.' }, { status: 409 })
  }
  if (result.error) return NextResponse.json({ error: result.error }, { status: 500 })
  if (result.data) {
    const oldDocument = validateArticleBlockDocument(existing.data.content_blocks)
    const previousPaths = collectManagedEditorialPaths(oldDocument.ok ? oldDocument.document : null, existing.data.cover_image_path)
    const nextPaths = collectManagedEditorialPaths(validated.input.contentBlocks, validated.input.coverImagePath)
    await cleanupUnreferencedEditorialMedia([...previousPaths].filter((path) => !nextPaths.has(path)))
  }
  return NextResponse.json({ article: result.data })
}
