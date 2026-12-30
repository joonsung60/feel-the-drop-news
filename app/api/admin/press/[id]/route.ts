import { NextRequest, NextResponse } from 'next/server'
import { canReadPress, isPressBotRequest } from '@/lib/press-auth'
import { loadPressArticle, publishPressRelease, pressReviewIssue } from '@/lib/press-service'
import { PRESS_BUCKET, pressRevision } from '@/lib/press-release'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'

export const runtime = 'nodejs'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await canReadPress(request))) return NextResponse.json({ error: '인증이 필요합니다.' }, { status: 401 })
  const { id } = await params
  try {
    const loaded = await loadPressArticle(id)
    if (!loaded) return NextResponse.json({ error: '보도자료 기사 없음' }, { status: 404 })
    const assetId = request.nextUrl.searchParams.get('asset')
    if (assetId) {
      const asset = loaded.metadata.assets.find(item => item.id === assetId && item.image)
      if (!asset) return NextResponse.json({ error: '이미지 없음' }, { status: 404 })
      const { data, error } = await supabase.storage.from(PRESS_BUCKET).download(asset.path)
      if (error || !data) return NextResponse.json({ error: '이미지 조회 실패' }, { status: 502 })
      return new NextResponse(await data.arrayBuffer(), { headers: {
        'Content-Type': asset.mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      } })
    }
    const { article, metadata } = loaded
    return NextResponse.json({
      ...loaded, revision: pressRevision(article.updated_at),
      blocked: pressReviewIssue(article, metadata),
    }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return NextResponse.json({ error: '보도자료 조회 실패' }, { status: 500 })
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isPressBotRequest(request)) return NextResponse.json({ error: 'Telegram 게시 인증이 필요합니다.' }, { status: 401 })
  const { id } = await params
  const body = await request.json().catch(() => null)
  if (!body || typeof body.feature !== 'boolean' || typeof body.revision !== 'string' || !/^[0-9a-f]{16}$/.test(body.revision)) {
    return NextResponse.json({ error: '검토한 기사 버전 및 홈 강조 지정 여부가 필요합니다.' }, { status: 400 })
  }
  try {
    return NextResponse.json(await publishPressRelease(id, body.revision, body.feature))
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '보도자료 발행 실패' }, { status: 409 })
  }
}
