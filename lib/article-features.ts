import { supabase } from '@/lib/supabase'
import { loadPublishedArticlesByIds, type ArticleListItem } from '@/lib/articles'
import { getArticlePath } from '@/lib/site'
import { episodeTitle } from '@/lib/feature-title'

export type FeatureCandidate = {
  article: ArticleListItem
  featuredAt: string
}

type FeatureRow = { article_id: string; featured_at: string }

export async function loadFeatureArticleIds(ids: string[]): Promise<{
  articleIds: Set<string>
  error: string | null
}> {
  const uniqueIds = Array.from(new Set(ids))
  if (uniqueIds.length === 0) return { articleIds: new Set(), error: null }
  const { data, error } = await supabase
    .from('article_features')
    .select('article_id')
    .in('article_id', uniqueIds)
  if (error) return { articleIds: new Set(), error: error.message }
  return {
    articleIds: new Set(((data ?? []) as Pick<FeatureRow, 'article_id'>[]).map((row) => row.article_id)),
    error: null,
  }
}

export async function loadPublishedFeatureCandidates(limit = 10): Promise<{
  features: FeatureCandidate[]
  error: string | null
}> {
  const { data, error } = await supabase
    .from('article_features')
    .select('article_id, featured_at, articles!inner(id)')
    .eq('articles.published', true)
    .order('featured_at', { ascending: false })
    .order('article_id', { ascending: true })
    .limit(limit)
  if (error) return { features: [], error: error.message }

  const rows = (data ?? []) as FeatureRow[]
  const loaded = await loadPublishedArticlesByIds(rows.map((row) => row.article_id))
  if (loaded.error) return { features: [], error: loaded.error }
  const articleById = new Map(loaded.articles.map((article) => [article.id, article]))
  return {
    features: rows.flatMap((row) => {
      const article = articleById.get(row.article_id)
      return article ? [{ article, featuredAt: row.featured_at }] : []
    }),
    error: null,
  }
}

const FEATURE_CATEGORY_FILTER = 'category.eq.특집,category.ilike.features'

function publishedFeatureArchive(head = false) {
  return supabase.from('articles')
    .select('id', { count: 'exact', head })
    .eq('published', true)
    .or(FEATURE_CATEGORY_FILTER)
}

type SeriesMembership = {
  series_id: string | null
  series_episode: number | null
  series_name: string | null
}

async function loadSeriesEpisodes(seriesId: string, currentId: string, seriesName: string | null) {
  const links: { href: string; title: string; episode: number; isCurrent: boolean }[] = []
  for (let from = 0; ; from += 100) {
    const { data, error } = await supabase.from('articles')
      .select('id, slug, title, series_episode')
      .eq('series_id', seriesId)
      .eq('published', true)
      .order('series_episode')
      .range(from, from + 99)
    if (error) throw new Error(`연재 기사 조회 실패: ${error.message}`)
    for (const row of data) {
      links.push({
        href: getArticlePath(row),
        title: episodeTitle(row.title, seriesName, row.series_episode),
        episode: row.series_episode,
        isCurrent: row.id === currentId,
      })
    }
    if (data.length < 100) return links
  }
}

export async function loadFeatureLinks(current: { id: string } & SeriesMembership) {
  let highlightsQuery = supabase.from('article_features')
    .select('article_id, articles!inner(id, slug, title)')
    .eq('articles.published', true)
    .neq('article_id', current.id)
    .order('featured_at', { ascending: false })
    .order('article_id', { ascending: true })
    .limit(3)
  let otherFeatures = supabase.from('articles')
    .select('id, slug, title')
    .eq('published', true)
    .or(FEATURE_CATEGORY_FILTER)
    .neq('id', current.id)
    .order('published_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(6)
  if (current.series_id) {
    highlightsQuery = highlightsQuery.or(`series_id.is.null,series_id.neq.${current.series_id}`, { referencedTable: 'articles' })
    otherFeatures = otherFeatures.or(`series_id.is.null,series_id.neq.${current.series_id}`)
  }
  const [series, related, picks] = await Promise.all([
    current.series_id ? loadSeriesEpisodes(current.series_id, current.id, current.series_name) : [],
    otherFeatures,
    highlightsQuery.returns<{ article_id: string; articles: { id: string; slug: string | null; title: string } }[]>(),
  ])
  if (picks.error) console.warn('[Feature] 주요 기사 조회 실패:', picks.error.message)
  const highlights = (picks.data ?? []).map(({ articles }) => ({ href: getArticlePath(articles), title: articles.title }))
  const highlightedIds = new Set((picks.data ?? []).map(row => row.article_id))
  const position = series.findIndex(row => row.isCurrent)
  return {
    series,
    seriesName: current.series_name,
    currentEpisode: current.series_episode,
    previousEpisode: position > 0 ? series[position - 1] : null,
    nextEpisode: position >= 0 ? series[position + 1] ?? null : null,
    highlights,
    related: (related.data ?? []).filter(row => !highlightedIds.has(row.id)).slice(0, 3)
      .map(row => ({ href: getArticlePath(row), title: row.title })),
  }
}

export async function loadFeatureArchivePage(options: { page: number; pageSize?: number }) {
  const pageSize = options.pageSize ?? 50
  const from = (options.page - 1) * pageSize
  const { data, error, count } = await publishedFeatureArchive()
    .order('published_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)

  if (error) return emptyArchive(options.page, error.message)
  const ids = (data ?? []).map((row) => row.id)
  const loaded = await loadPublishedArticlesByIds(ids)
  if (loaded.error) return emptyArchive(options.page, loaded.error)
  const articleById = new Map(loaded.articles.map((article) => [article.id, article]))
  const articles = ids.flatMap((id) => articleById.get(id) ?? [])
  const totalItems = count ?? 0
  return {
    articles,
    error: null,
    page: options.page,
    totalItems,
    totalPages: Math.ceil(totalItems / pageSize),
  }
}

export async function loadFeatureArchivePageParams(pageSize = 50): Promise<number[]> {
  const { count, error } = await publishedFeatureArchive(true)
  if (error) {
    console.warn('[Feature Archive] 페이지 수 조회 실패, 추가 정적 페이지를 생략합니다:', error.message)
    return []
  }
  const totalPages = Math.ceil((count ?? 0) / pageSize)
  return Array.from({ length: Math.max(totalPages - 1, 0) }, (_, index) => index + 2)
}

function emptyArchive(page: number, error: string) {
  return { articles: [], error, page, totalItems: 0, totalPages: 0 }
}
