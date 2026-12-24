import { supabaseAdmin as supabase } from './supabase-admin'
import { validateArticleBlockDocument, projectBlocksToContent, type ArticleBlockDocument } from './article-blocks'
import { detectEditorialImageMime, MAX_EDITORIAL_IMAGE_BYTES, createEditorialStoragePath, EDITORIAL_MEDIA_BUCKET } from './editorial-media'
import { triggerDeployHook } from './deploy-hook'
import { cleanupUnreferencedEditorialMedia } from './editorial-media-cleanup'
import { randomUUID } from 'node:crypto'
import { isPressKey, pressSourceId, pressRevision, pressAttribution, privateImageId, privateImageUrl, selectedPressAssets, sha256, PRESS_BUCKET, type PressMetadata, type PressReview, type PressAsset } from './press-release'

export type PressArticle = {
  id: string
  generation_key: string
  title: string
  content: string
  content_blocks: ArticleBlockDocument
  image_url: string | null
  cover_image_mode: string | null
  cover_image_path: string | null
  published: boolean
  created_at: string
  updated_at: string | null
  embargo_until: string | null
  press_review: PressReview
  press_deploy_pending: boolean
  category: string | null
  genre: string | null
  tags: string[]
  slug: string | null
}

export async function loadPressArticle(id: string) {
  const { data, error } = await supabase.from('articles').select('id,generation_key,title,content,content_blocks,image_url,cover_image_mode,cover_image_path,published,created_at,updated_at,embargo_until,press_review,press_deploy_pending,category,genre,tags,slug').eq('id', id).maybeSingle()
  if (error) throw new Error('기사 조회 실패')
  if (!data || !isPressKey(data.generation_key)) return null
  const article = data as PressArticle
  const { data: source, error: sourceError } = await supabase.from('text_sources').select('press_metadata').eq('id', pressSourceId(article.generation_key)).maybeSingle()
  if (sourceError || !source?.press_metadata) throw new Error('보도자료 원본 조회 실패')
  return { article, metadata: source.press_metadata as PressMetadata }
}

export function parsePressReview(value: unknown): PressReview | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (typeof v.provider !== 'string' || typeof v.coverCredit !== 'string' ||
    typeof v.embargoKnown !== 'boolean' || typeof v.rightsConfirmed !== 'boolean') return null
  return { provider: v.provider.trim(), coverCredit: v.coverCredit.trim(), embargoKnown: v.embargoKnown, rightsConfirmed: v.rightsConfirmed }
}

export function pressPublicPath(article: Pick<PressArticle, 'id' | 'created_at'>, asset: PressAsset) {
  const hex = sha256(article.id + ':' + asset.id)
  const uuid = hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32)
  const mime = asset.mime as 'image/jpeg' | 'image/png' | 'image/webp'
  return createEditorialStoragePath(mime, new Date(article.created_at), uuid)
}

export function pressReviewIssue(article: PressArticle, metadata: PressMetadata): string | null {
  if (article.published) return null
  if (!parsePressReview(article.press_review)) return '보도자료 메타데이터 형식이 올바르지 않습니다.'
  const document = validateArticleBlockDocument(article.content_blocks)
  if (!document.ok) return '기사 본문 형식이 올바르지 않습니다.'
  const cover = article.cover_image_mode === 'none' ? null : article.image_url
  try {
    if (selectedPressAssets(document.document, cover, metadata).some(asset => asset.size > MAX_EDITORIAL_IMAGE_BYTES)) return '8MB 이하의 기사 이미지가 필요합니다.'
  } catch {
    return '보도자료의 이미지 선택을 확인하세요.'
  }
  return null
}

export async function preparePressReview(id: string, revision: string) {
  const loaded = await loadPressArticle(id)
  if (!loaded) throw new Error('보도자료 기사를 찾을 수 없습니다.')
  const { article, metadata } = loaded
  if (pressRevision(article.updated_at) !== revision) throw new Error('기사 내용이 변경되었습니다. 최신 검토 카드를 확인하세요.')
  const reason = pressReviewIssue(article, metadata)
  if (reason) throw new Error(reason)
  return loaded
}

export function restorePressDraftMedia(article: PressArticle, metadata: PressMetadata) {
  const assets = new Map(metadata.assets.filter(asset => asset.image).map(asset => [pressPublicPath(article, asset), asset]))
  const cover = assets.get(article.cover_image_path ?? '')
  const contentBlocks: ArticleBlockDocument = {
    version: 1,
    blocks: article.content_blocks.blocks.map(block => {
      if (block.type !== 'image') return block
      const asset = assets.get(block.storagePath ?? '')
      return asset ? { ...block, src: privateImageUrl(asset), storagePath: undefined } : block
    }),
  }
  return {
    published: false, updated_at: new Date().toISOString(),
    content: projectBlocksToContent(contentBlocks), content_blocks: contentBlocks,
    image_url: cover ? privateImageUrl(cover) : article.image_url,
    cover_image_path: null, press_review: { ...article.press_review, rightsConfirmed: false },
  }
}

async function deployPress(articleId: string) {
  const { data: claim, error } = await supabase.rpc('claim_press_deploy', { requested_id: articleId })
  if (error || !claim) return { published: true, deploy: { success: false, error: '배포 작업 진행 중 또는 상태 확인 필요' } }
  const deploy = await triggerDeployHook()
  await supabase.from('articles').update({ press_deploy_pending: !deploy.success, press_deploy_claimed_at: null })
    .eq('id', articleId).eq('published', true).eq('press_deploy_claimed_at', claim)
  return { published: true, deploy }
}

export async function publishPressRelease(id: string, revision: string, feature: boolean) {
  const { article, metadata } = await preparePressReview(id, revision)
  if (article.published) {
    if (!article.press_deploy_pending) return { published: true, deploy: { success: true } }
    return deployPress(id)
  }
  const cover = article.cover_image_mode === 'none' ? null : article.image_url
  const selected = selectedPressAssets(article.content_blocks, cover, metadata)
  const claim = randomUUID()
  const { data: claimed, error: claimError } = await supabase.rpc('claim_press_publication', {
    requested_id: id, expected_updated_at: article.updated_at, claim,
  })
  if (claimError || !claimed) throw new Error('다른 발행 요청이 진행 중이거나 기사 내용이 변경되었습니다.')
  const publicAssets = new Map<string, { url: string; path: string }>()
  const uploaded: string[] = []
  try {
    // Promote selected assets only after the authorized editor presses a publish button.
    for (const asset of selected) {
      const { data, error } = await supabase.storage.from(PRESS_BUCKET).download(asset.path)
      if (error || !data) throw new Error('비공개 이미지 읽기 실패')
      const bytes = new Uint8Array(await data.arrayBuffer())
      const mime = detectEditorialImageMime(bytes)
      if (!mime || mime !== asset.mime || sha256(bytes) !== asset.id || bytes.length > MAX_EDITORIAL_IMAGE_BYTES) {
        throw new Error('이미지 형식 또는 용량 확인 필요 (최대 8MB)')
      }
      const path = pressPublicPath(article, asset)
      const { error: uploadError } = await supabase.storage.from(EDITORIAL_MEDIA_BUCKET).upload(path, bytes, { contentType: mime, upsert: true, cacheControl: '31536000' })
      if (uploadError) throw new Error('기사 이미지 공개 전환 실패')
      uploaded.push(path)
      publicAssets.set(asset.id, { url: supabase.storage.from(EDITORIAL_MEDIA_BUCKET).getPublicUrl(path).data.publicUrl, path })
    }
    const finalCover = cover ? publicAssets.get(privateImageId(cover)!) : null
    const document: ArticleBlockDocument = {
      version: 1,
      blocks: article.content_blocks.blocks.map(block => {
        if (block.type !== 'image') return block
        const asset = publicAssets.get(privateImageId(block.src)!)!
        return { ...block, src: asset.url, storagePath: asset.path }
      }),
    }
    const finalBlocks = pressAttribution(document, article.press_review)
    const { error } = await supabase.rpc('publish_press_article', {
      requested_id: id, expected_updated_at: article.updated_at, claim, final_content: projectBlocksToContent(finalBlocks),
      final_blocks: finalBlocks, final_image_url: finalCover?.url ?? null,
      final_cover_path: finalCover?.path ?? null, make_feature: feature,
    })
    if (error) throw new Error('기사 내용이 변경되었거나 발행 조건을 충족하지 못했습니다.')
  } catch (error) {
    const { data: current } = await supabase.from('articles').select('press_publish_claim').eq('id', id).maybeSingle()
    if (current?.press_publish_claim === claim) {
      try {
        if (uploaded.length) await cleanupUnreferencedEditorialMedia(uploaded)
      } finally {
        await supabase.rpc('release_press_publication', { requested_id: id, claim })
      }
    }
    throw error
  }
  return deployPress(id)
}
