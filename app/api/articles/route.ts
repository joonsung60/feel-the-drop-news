import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'
import { canReadPress } from '@/lib/press-auth'
import { isPressKey } from '@/lib/press-release'

const MAX_LIMIT = 100
const SEARCH_MAX_LIMIT = 20

function escapeIlike(value: string): string {
  return value.replace(/[\\%_,]/g, (ch) => `\\${ch}`)
}

export async function GET(req: NextRequest) {
  const published = req.nextUrl.searchParams.get('published')
  const search = req.nextUrl.searchParams.get('search')?.trim() ?? ''
  const limitParam = Number(req.nextUrl.searchParams.get('limit') ?? 50)
  const baseLimit = Number.isFinite(limitParam)
    ? Math.min(Math.max(Math.trunc(limitParam), 1), MAX_LIMIT)
    : 50
  const limit = search ? Math.min(baseLimit, SEARCH_MAX_LIMIT) : baseLimit

  let query = supabase
    .from('articles')
    .select('id, title, content, published, published_at, created_at, updated_at, cluster_id, image_url, slug, category, genre, tags, generation_key')
    .limit(limit)

  if (published === 'true' || published === 'false') {
    query = query.eq('published', published === 'true')
  }
  const pressAuthorized = await canReadPress(req)
  if (!pressAuthorized) {
    query = query.or('published.eq.true,generation_key.is.null,generation_key.not.like.press:%')
  }

  if (search) {
    const pattern = `%${escapeIlike(search)}%`
    query = query.or(`title.ilike.${pattern},slug.ilike.${pattern}`)
  }

  query =
    published === 'true'
      ? query.order('published_at', { ascending: false, nullsFirst: false })
      : query.order('created_at', { ascending: false })

  const { data, error } = await query

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  const articles = pressAuthorized ? data ?? [] : (data ?? [])
    .filter(article => article.published || !isPressKey(article.generation_key))
    .map(({ generation_key, ...article }) => { void generation_key; return article })
  return NextResponse.json({ articles })
}
