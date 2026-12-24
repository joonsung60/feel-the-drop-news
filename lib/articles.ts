import { episodeTitle } from '@/lib/feature-title'
import { articleCountries, countryName, countryStats } from './countries'
import { hasArticleTag } from '@/lib/article-tags'
import { supabase } from '@/lib/supabase'
import { cache } from 'react'
import {
  matchesCategory,
  matchesGenre,
  normalizeTaxonomySlug,
} from '@/lib/taxonomy'
import { resolveArticleListCoverImage, type ArticleCoverImageMode } from '@/lib/article-cover'

const ARTICLE_LIST_SELECT = 'id, slug, title, content, content_blocks, published_at, cluster_id, image_url, cover_image_mode, category, genre, tags, series_episode, ...feature_series(series_name:name)'

export type ArticleListItem = {
  seriesName?: string | null
  seriesEpisode?: number | null
  id: string
  slug: string | null
  title: string
  content: string
  content_blocks: unknown | null
  published_at: string | null
  cluster_id: string | null
  article_image_url: string | null
  imageUrl: string | null
  category: string | null
  tags?: string[] | null
  genre: string | null
}

type ArticleRow = {
  series_name: string | null
  series_episode: number | null
  id: string
  slug: string | null
  title: string
  content: string
  content_blocks: unknown | null
  published_at: string | null
  cluster_id: string | null
  image_url: string | null
  cover_image_mode: ArticleCoverImageMode
  category: string | null
  tags?: string[] | null
  genre: string | null
}

type ClusterArticleRow = {
  cluster_id: string
  raw_article_id: string
}

type RawArticleImageRow = {
  id: string
  image_url: string | null
}

type LoadArticlesOptions = {
  limit?: number
  category?: string
  tag?: string
  genre?: string
}

type ArchiveIndexRow = Pick<
  ArticleRow,
  'id' | 'slug' | 'published_at' | 'category' | 'genre' | 'tags'
>

type LoadArchivePageOptions = {
  page: number
  pageSize?: number
  category?: string
  tag?: string
  genre?: string
}

export type ArchivePageResult = {
  articles: ArticleListItem[]
  error: string | null
  page: number
  totalItems: number
  totalPages: number
}

type ArticleViewRow = {
  slug: string
  views_30d: number
}

export async function loadPublishedArticles(
  options: LoadArticlesOptions = {}
): Promise<{ articles: ArticleListItem[]; error: string | null }> {
  const limit = options.limit ?? 50

  if (options.category || options.genre || options.tag) {
    const result = await loadArchivePage({
      category: options.category,
      genre: options.genre,
      tag: options.tag,
      page: 1,
      pageSize: limit,
    })
    return { articles: result.articles, error: result.error }
  }

  const { data, error } = await supabase
    .from('articles')
    .select(ARTICLE_LIST_SELECT)
    .eq('published', true)
    .order('published_at', { ascending: false })
    .limit(limit)

  if (error) {
    return { articles: [], error: error.message }
  }

  const rows = (data ?? []) as ArticleRow[]

  const imageByCluster = await loadImagesByCluster(rows)

  const articles = rows.map((row) => toArticleListItem(row, imageByCluster))

  return { articles, error: null }
}

export async function loadPublishedArticleById(
  id: string
): Promise<{ article: ArticleListItem | null; error: string | null }> {
  const { data, error } = await supabase
    .from('articles')
    .select(ARTICLE_LIST_SELECT)
    .eq('id', id)
    .eq('published', true)
    .maybeSingle()

  if (error) return { article: null, error: error.message }
  if (!data) return { article: null, error: null }

  const row = data as ArticleRow
  const imageByCluster = await loadImagesByCluster([row])
  return { article: toArticleListItem(row, imageByCluster), error: null }
}

export async function loadPublishedArticlesByIds(
  ids: string[]
): Promise<{ articles: ArticleListItem[]; error: string | null }> {
  const uniqueIds = Array.from(new Set(ids))
  if (uniqueIds.length === 0) return { articles: [], error: null }

  const { data, error } = await supabase
    .from('articles')
    .select(ARTICLE_LIST_SELECT)
    .eq('published', true)
    .in('id', uniqueIds)
  if (error) return { articles: [], error: error.message }

  const rows = (data ?? []) as ArticleRow[]
  const imageByCluster = await loadImagesByCluster(rows)
  return { articles: rows.map((row) => toArticleListItem(row, imageByCluster)), error: null }
}

const loadPublishedArchiveIndex = cache(async (): Promise<{
  rows: ArchiveIndexRow[]
  error: string | null
}> => {
  const pageSize = 1000
  const rows: ArchiveIndexRow[] = []

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('articles')
      .select('id, slug, published_at, category, genre, tags')
      .eq('published', true)
      .order('published_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1)

    if (error) return { rows: [], error: error.message }

    const batch = (data ?? []) as ArchiveIndexRow[]
    rows.push(...batch)
    if (batch.length < pageSize) break
  }

  return { rows, error: null }
})

// Archive navigation groups several distinct styles under EDM. Recommendations
// only merge alternative spellings of the same genre.
const recommendationGenreAliases = new Map([
  ['테크노', 'techno'], ['하우스', 'house'], ['트랜스', 'trance'],
  ['덥스텝', 'dubstep'], ['앰비언트', 'ambient'],
  ['dnb', 'drum-and-bass'], ['d-and-b', 'drum-and-bass'],
  ['드럼-앤-베이스', 'drum-and-bass'], ['드럼앤베이스', 'drum-and-bass'],
  ['electronic-dance-music', 'edm'],
])

function recommendationGenre(value: string | null) {
  const normalized = normalizeTaxonomySlug(value)
  return recommendationGenreAliases.get(normalized) ?? normalized
}

export async function loadArticleRecommendations(current: Pick<ArticleListItem, 'id' | 'genre' | 'category' | 'tags'>): Promise<{
  related: { article: ArticleListItem; reason: string }[]
  latest: ArticleListItem[]
  error: string | null
}> {
  const index = await loadPublishedArchiveIndex()
  if (index.error) return { related: [], latest: [], error: index.error }

  const genre = recommendationGenre(current.genre)
  const tags = new Set(current.tags)
  const seen = new Set([current.id])
  const candidates = index.rows.filter(row => {
    if (seen.has(row.id)) return false
    seen.add(row.id)
    return true
  })
  // The index sorts by descending timestamp then id. PostgreSQL places nulls
  // first in descending order, so put undated articles after dated candidates.
  candidates.sort((a, b) => Number(a.published_at == null) - Number(b.published_at == null))
  const ranked = candidates.flatMap(row => {
    const sameGenre = Boolean(genre) && recommendationGenre(row.genre) === genre
    const sharedTags = [...new Set(row.tags)].filter(tag => tags.has(tag))
    if (!sameGenre && !sharedTags.length) return []
    const tier = sameGenre ? (sharedTags.length ? 3 : 2) : 1
    const country = articleCountries(sharedTags.slice(0, 1))[0]
    const reason = sameGenre ? current.genre!.trim() : country ? countryName(country) : sharedTags[0]
    return [{ id: row.id, reason, tier, tagCount: sharedTags.length }]
  }).sort((a, b) => b.tier - a.tier || b.tagCount - a.tagCount).slice(0, 3)
  const relatedIds = new Set(ranked.map(item => item.id))
  const latestIds = current.category
    ? candidates.filter(row => !relatedIds.has(row.id) && matchesCategory(row.category, current.category!))
        .slice(0, 3).map(row => row.id)
    : []
  const loaded = await loadPublishedArticlesByIds([...relatedIds, ...latestIds])
  const byId = new Map(loaded.articles.map(article => [article.id, article]))
  return {
    related: ranked.flatMap(({ id, reason }) => {
      const article = byId.get(id)
      return article ? [{ article, reason }] : []
    }),
    latest: latestIds.flatMap(id => byId.get(id) ?? []),
    error: loaded.error,
  }
}

const ARCHIVE_PAGE_SIZE = 50

export async function loadCountryIndex() {
  const { rows, error } = await loadPublishedArchiveIndex()
  if (error) throw new Error(error)
  return countryStats(rows).map(({ code, name, count }) => ({
    code, count, name, pages: Math.ceil(count / ARCHIVE_PAGE_SIZE),
  })).sort((a, b) => a.name.localeCompare(b.name, 'ko'))
}

function countryRanking(rows: ArchiveIndexRow[]) {
  const stats = countryStats(rows)
  const korea = stats.find(item => item.code === 'kr')
  const top = stats.filter(item => item.code !== 'kr')
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko')).slice(0, 9)
  return { korea, top, stats }
}

async function countryHeadlines(ids: string[]) {
  const { data, error: readError } = ids.length
    ? await supabase.from('articles').select('id, slug, title').eq('published', true).in('id', ids)
    : { data: [], error: null }
  if (readError) throw new Error(readError.message)
  return new Map((data ?? []).map(row => [row.id, row]))
}

export async function loadCountryHub() {
  const { rows, error } = await loadPublishedArchiveIndex()
  if (error) throw new Error(error)
  const { korea, top, stats } = countryRanking(rows)
  const recent = new Map(['kr', ...top.map(item => item.code)].map(code => [code, [] as string[]]))
  // Keep the archive's timestamp and id ordering, with undated entries last.
  const ordered = [...rows.filter(row => row.published_at), ...rows.filter(row => !row.published_at)]
  for (const row of ordered) {
    for (const code of articleCountries(row.tags)) {
      const ids = recent.get(code)
      if (ids && ids.length < 3) ids.push(row.id)
    }
  }
  const domestic = recent.get('kr')!
  const ids = [...new Set(top.flatMap(item => recent.get(item.code)!))]
  const [cards, headlines] = await Promise.all([loadPublishedArticlesByIds(domestic), countryHeadlines(ids)])
  if (cards.error) throw new Error(cards.error)
  const byId = new Map(cards.articles.map(article => [article.id, article]))
  return {
    korea: {
      name: countryName('kr'), count: korea?.count ?? 0,
      articles: domestic.flatMap(id => byId.get(id) ?? []),
    },
    overseas: top.map(({ code, name, count }) => ({
      code, name, count, articles: recent.get(code)!.flatMap(id => headlines.get(id) ?? []),
    })),
    others: stats.filter(item => !recent.has(item.code)).sort((a, b) => a.name.localeCompare(b.name, 'ko')),
  }
}

export async function loadCountryNews() {
  const { rows, error } = await loadPublishedArchiveIndex()
  if (error) throw new Error(error)
  const { korea, top } = countryRanking(rows)
  const ranked = korea ? [korea, ...top] : top
  const ids = [...new Set(ranked.map(item => item.latestId))]
  const articles = await countryHeadlines(ids)
  const result = ranked.map(({ code, name, count, latestId }) => ({
    code, name, count, latest: articles.get(latestId),
  }))
  if (!korea) result.unshift({ code: 'kr', name: countryName('kr'), count: 0, latest: undefined })
  return result
}

export async function loadArchivePage(
  options: LoadArchivePageOptions
): Promise<ArchivePageResult> {
  const pageSize = options.pageSize ?? ARCHIVE_PAGE_SIZE
  const index = await loadPublishedArchiveIndex()

  if (index.error) {
    return {
      articles: [],
      error: index.error,
      page: options.page,
      totalItems: 0,
      totalPages: 0,
    }
  }

  const matchingRows = index.rows
    .filter((row) => !options.category || matchesCategory(row.category, options.category))
    .filter((row) => !options.genre || matchesGenre(row.genre, options.genre))
    .filter((row) => !options.tag || hasArticleTag(row.tags, options.tag))
  const totalItems = matchingRows.length
  const totalPages = Math.ceil(totalItems / pageSize)
  const offset = (options.page - 1) * pageSize
  const pageRows = matchingRows.slice(offset, offset + pageSize)

  if (pageRows.length === 0) {
    return {
      articles: [],
      error: null,
      page: options.page,
      totalItems,
      totalPages,
    }
  }

  const ids = pageRows.map((row) => row.id)
  const { data, error } = await supabase
    .from('articles')
    .select(ARTICLE_LIST_SELECT)
    .eq('published', true)
    .in('id', ids)

  if (error) {
    return {
      articles: [],
      error: error.message,
      page: options.page,
      totalItems,
      totalPages,
    }
  }

  const rowById = new Map(
    ((data ?? []) as ArticleRow[]).map((row) => [row.id, row])
  )
  const rows = ids
    .map((id) => rowById.get(id))
    .filter((row): row is ArticleRow => Boolean(row))
  const imageByCluster = await loadImagesByCluster(rows)

  return {
    articles: rows.map((row) => toArticleListItem(row, imageByCluster)),
    error: null,
    page: options.page,
    totalItems,
    totalPages,
  }
}

export async function loadArchivePageParams(options: {
  category?: string
  tag?: string
  genre?: string
  pageSize?: number
} = {}): Promise<number[]> {
  const index = await loadPublishedArchiveIndex()
  if (index.error) throw new Error(`Failed to load archive index: ${index.error}`)

  const totalItems = index.rows
    .filter((row) => !options.category || matchesCategory(row.category, options.category))
    .filter((row) => !options.genre || matchesGenre(row.genre, options.genre))
    .filter((row) => !options.tag || hasArticleTag(row.tags, options.tag))
    .length
  const totalPages = Math.ceil(totalItems / (options.pageSize ?? ARCHIVE_PAGE_SIZE))

  return Array.from({ length: Math.max(totalPages - 1, 0) }, (_, index) => index + 2)
}

export async function loadPopularArticles(
  latestArticles: ArticleListItem[],
  limit = 5
): Promise<ArticleListItem[]> {
  const fallback = latestArticles.slice(0, limit)
  const { data: viewData, error: viewError } = await supabase
    .from('article_views')
    .select('slug, views_30d')
    .order('views_30d', { ascending: false })
    .limit(limit)

  if (viewError) {
    console.warn('[Popular Articles] article_views 조회 실패, 최신 기사로 대체:', viewError.message)
    return fallback
  }

  const rankedViews = ((viewData ?? []) as ArticleViewRow[])
    .filter((row) => row.views_30d > 0)
  if (rankedViews.length === 0) return fallback

  const rankedSlugs = rankedViews.map((row) => row.slug)
  const { data: articleData, error: articleError } = await supabase
    .from('articles')
    .select(ARTICLE_LIST_SELECT)
    .eq('published', true)
    .in('slug', rankedSlugs)

  if (articleError) {
    console.warn('[Popular Articles] 발행 기사 매칭 실패, 최신 기사로 대체:', articleError.message)
    return fallback
  }

  const articleBySlug = new Map<string, ArticleRow>(
    ((articleData ?? []) as ArticleRow[])
      .filter((row): row is ArticleRow & { slug: string } => Boolean(row.slug))
      .map((row) => [row.slug, row])
  )
  const rankedRows = rankedSlugs
    .map((slug) => articleBySlug.get(slug))
    .filter((row): row is ArticleRow => Boolean(row))
  const imageByCluster = await loadImagesByCluster(rankedRows)
  const popular: ArticleListItem[] = rankedRows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: episodeTitle(row.title, row.series_name, row.series_episode),
    seriesName: row.series_name,
    seriesEpisode: row.series_episode,
    content: row.content,
    content_blocks: row.content_blocks,
    published_at: row.published_at,
    cluster_id: row.cluster_id,
    article_image_url: isUsableImageUrl(row.image_url) ? row.image_url : null,
    imageUrl: resolveArticleListCoverImage({ mode: row.cover_image_mode, articleImageUrl: row.image_url, clusterImageUrl: row.cluster_id ? imageByCluster.get(row.cluster_id) : null, content: row.content }),
    category: row.category,
    genre: row.genre,
    tags: row.tags ?? [],
  }))
  const usedIds = new Set(popular.map((article) => article.id))

  for (const article of latestArticles) {
    if (popular.length >= limit) break
    if (usedIds.has(article.id)) continue
    popular.push(article)
    usedIds.add(article.id)
  }

  return popular
}

export async function loadClusterImageUrl(clusterId: string | null): Promise<string | null> {
  if (!clusterId) return null

  const { data: caData } = await supabase
    .from('cluster_articles')
    .select('raw_article_id')
    .eq('cluster_id', clusterId)

  const rawIds = ((caData ?? []) as { raw_article_id: string }[])
    .map((row) => row.raw_article_id)
    .filter(Boolean)
  if (rawIds.length === 0) return null

  const { data: rawData } = await supabase
    .from('raw_articles')
    .select('image_url')
    .in('id', rawIds)
    .not('image_url', 'is', null)

  return firstUsableImageUrl((rawData ?? []) as { image_url: string | null }[])
}

async function loadImagesByCluster(rows: ArticleRow[]): Promise<Map<string, string>> {
  const clusterIds = Array.from(
    new Set(rows.map((row) => row.cluster_id).filter((id): id is string => Boolean(id)))
  )
  const imageByCluster = new Map<string, string>()

  if (clusterIds.length === 0) return imageByCluster

  const { data: caData } = await supabase
    .from('cluster_articles')
    .select('cluster_id, raw_article_id')
    .in('cluster_id', clusterIds)

  const clusterArticles = (caData ?? []) as ClusterArticleRow[]
  const rawIds = Array.from(
    new Set(clusterArticles.map((ca) => ca.raw_article_id).filter(Boolean))
  )

  if (rawIds.length === 0) return imageByCluster

  const { data: rawData } = await supabase
    .from('raw_articles')
    .select('id, image_url')
    .in('id', rawIds)
    .not('image_url', 'is', null)

  const imageByRawId = new Map<string, string>()
  for (const row of (rawData ?? []) as RawArticleImageRow[]) {
    if (isUsableImageUrl(row.image_url)) imageByRawId.set(row.id, row.image_url)
  }

  for (const ca of clusterArticles) {
    if (imageByCluster.has(ca.cluster_id)) continue
    const img = imageByRawId.get(ca.raw_article_id)
    if (img) imageByCluster.set(ca.cluster_id, img)
  }

  return imageByCluster
}

function toArticleListItem(
  row: ArticleRow,
  imageByCluster: Map<string, string>
): ArticleListItem {
  return {
    id: row.id,
    slug: row.slug,
    title: episodeTitle(row.title, row.series_name, row.series_episode),
    seriesName: row.series_name,
    seriesEpisode: row.series_episode,
    content: row.content,
    content_blocks: row.content_blocks,
    published_at: row.published_at,
    cluster_id: row.cluster_id,
    article_image_url: isUsableImageUrl(row.image_url) ? row.image_url : null,
    imageUrl: resolveArticleListCoverImage({ mode: row.cover_image_mode, articleImageUrl: row.image_url, clusterImageUrl: row.cluster_id ? imageByCluster.get(row.cluster_id) : null, content: row.content }),
    category: row.category,
    genre: row.genre,
    tags: row.tags ?? [],
  }
}

function firstUsableImageUrl(rows: { image_url: string | null }[]): string | null {
  return rows.find((row) => isUsableImageUrl(row.image_url))?.image_url ?? null
}

export function isUsableImageUrl(url: string | null): url is string {
  if (!url) return false
  if (!/^https?:\/\//i.test(url)) return false

  const lower = url.toLowerCase()
  // static.ra.co often rejects hotlinked image requests with Cloudflare 403.
  if (lower.includes('static.ra.co/images/')) return false

  return true
}
