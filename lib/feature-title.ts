// Earlier entries included their explicitly assigned series and episode in title.
export function episodeTitle(title: string, seriesName?: string | null, episode?: number | null): string {
  if (!seriesName || episode == null) return title
  const prefix = `${seriesName} (${episode}) - `
  const unmarked = title.replace(/^\[특집\]\s*/, '')
  if (!unmarked.startsWith(prefix)) return title
  return unmarked.slice(prefix.length).trim() || title
}

export function articleMetadataTitle(title: string, seriesName?: string | null, episode?: number | null): string {
  if (!seriesName || episode == null) return title
  return `[특집] ${seriesName} (${episode}) - ${episodeTitle(title, seriesName, episode)}`
}
