type SeriesInfo = { seriesName?: string | null; seriesEpisode?: number | null }

export function SeriesByline({ article, className = 'text-neutral-600' }: { article: SeriesInfo; className?: string }) {
  if (!article.seriesName || article.seriesEpisode == null) return null
  return <p className={`mb-1 text-xs font-medium ${className}`}>{article.seriesName} · {article.seriesEpisode}회</p>
}
