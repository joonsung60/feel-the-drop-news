import { NextRequest, NextResponse } from 'next/server'
import { authorizeAdminRequest } from '@/lib/admin-api-auth'
import { extractFirstMarkdownImage } from '@/lib/article-body'
import { isUsableImageUrl, loadClusterImageUrl } from '@/lib/articles'
import { resolveArticleCoverImage, shouldShowCoverInArticle } from '@/lib/article-cover'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'
import { isPressKey, privateImageId } from '@/lib/press-release'
import { validateArticleBlockDocument } from '@/lib/article-blocks'

const ARTICLE_SELECT =
  'id, title, content, content_blocks, published, published_at, created_at, updated_at, cluster_id, image_url, cover_image_mode, cover_image_path, show_cover_in_article, slug, category, genre, tags, generation_key'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authorization = await authorizeAdminRequest(request)
  if (!authorization.ok) return authorization.response

  const { id } = await params
  if (!id) return NextResponse.json({ error: 'id가 필요합니다.' }, { status: 400 })

  const { data: article, error } = await supabase
    .from('articles')
    .select(ARTICLE_SELECT)
    .eq('id', id)
    .maybeSingle()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!article) return NextResponse.json({ error: '기사를 찾을 수 없습니다.' }, { status: 404 })

  const clusterImageUrl = article.cover_image_mode === 'none' || article.cover_image_mode === 'custom'
    ? null : await loadClusterImageUrl(article.cluster_id)
  const coverImageUrl = resolveArticleCoverImage({
    mode: article.cover_image_mode,
    articleImageUrl: isUsableImageUrl(article.image_url) ? article.image_url : null,
    clusterImageUrl,
    inlineImageUrl: extractFirstMarkdownImage(article.content),
  })
  const leadingImageUrl = shouldShowCoverInArticle(article.show_cover_in_article)
    ? coverImageUrl
    : null

  if (isPressKey(article.generation_key) && !article.published) {
    const authenticatedUrl = (url: string | null) => {
      const assetId = privateImageId(url)
      return assetId ? new URL('/api/admin/press/' + id + '?asset=' + assetId, request.nextUrl.origin).href : url
    }
    const doc = validateArticleBlockDocument(article.content_blocks)
    const blocks = doc.ok ? { ...doc.document, blocks: doc.document.blocks.map(block => block.type === 'image' ? { ...block, src: authenticatedUrl(block.src)! } : block) } : article.content_blocks
    return NextResponse.json({ article: { ...article, image_url: authenticatedUrl(article.image_url), content_blocks: blocks }, leadingImageUrl: authenticatedUrl(leadingImageUrl) })
  }
  return NextResponse.json({ article, leadingImageUrl })
}
