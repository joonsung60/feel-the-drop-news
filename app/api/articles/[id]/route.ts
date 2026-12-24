import { validateArticleTags } from '@/lib/article-tags'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'
import { triggerDeployHook } from '@/lib/deploy-hook'
import { deleteDraftArticle } from '@/lib/article-delete-service'
import { canReadPress } from '@/lib/press-auth'
import { isPressKey } from '@/lib/press-release'

function normalizeArticleInput(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeOptionalInput(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized.length > 0 ? normalized : null
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  if (!id) {
    return NextResponse.json({ error: 'id가 필요합니다.' }, { status: 400 })
  }

  const body = await req.json().catch(() => ({}))
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: '요청 본문은 객체여야 합니다.' }, { status: 400 })
  }
  const tags = 'tags' in body ? validateArticleTags(body.tags) : null
  if (tags && !tags.ok) return NextResponse.json({ error: tags.error }, { status: 400 })
  const title = normalizeArticleInput(body.title)
  const content = normalizeArticleInput(body.content)
  const category = normalizeOptionalInput(body.category)
  const genre = normalizeOptionalInput(body.genre)

  if (title.length < 4) {
    return NextResponse.json({ error: '제목이 너무 짧습니다.' }, { status: 400 })
  }

  if (content.length < 80) {
    return NextResponse.json({ error: '본문이 너무 짧습니다.' }, { status: 400 })
  }

  const { data: existing, error: fetchError } = await supabase
    .from('articles')
    .select('id, published, generation_key')
    .eq('id', id)
    .maybeSingle()

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 })
  }

  if (!existing) {
    return NextResponse.json({ error: '기사를 찾을 수 없습니다.' }, { status: 404 })
  }
  if (isPressKey(existing.generation_key)) return NextResponse.json({ error: '보도자료는 Editorial Editor에서 수정하세요.' }, { status: 409 })

  const { data, error } = await supabase
    .from('articles')
    .update({ title, content, content_blocks: null, category, genre, ...(tags?.ok ? { tags: tags.tags } : {}), updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('id, title, content, published, published_at, created_at, updated_at, cluster_id, image_url, slug, category, genre, tags')
    .maybeSingle()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (existing.published) {
    await triggerDeployHook()
  }

  return NextResponse.json({ article: data })
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  if (!id) {
    return NextResponse.json({ error: 'id가 필요합니다.' }, { status: 400 })
  }

  const { data, error } = await supabase.from('articles').select('generation_key, press_publish_claim').eq('id', id).maybeSingle()
  if (error) return NextResponse.json({ error: '기사 조회 실패' }, { status: 500 })
  if (isPressKey(data?.generation_key) && !(await canReadPress(req))) return NextResponse.json({ error: '인증 필요' }, { status: 401 })
  if (data?.press_publish_claim) return NextResponse.json({ error: '보도자료 발행 처리 중입니다.' }, { status: 409 })
  const result = await deleteDraftArticle(id)
  return NextResponse.json(result.body, { status: result.status })
}
