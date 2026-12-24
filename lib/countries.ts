// ISO 3166-1 alpha-2. Intl also recognises macroregions and reserved codes.
const codes = new Set((
  'aw af ao ai ax al ad ae ar am as aq tf ag au at az bi be bj bq bf bd bg bh ' +
  'bs ba bl by bz bm bo br bb bn bt bv bw cf ca cc ch cl cn ci cm cd cg ck co ' +
  'km cv cr cu cw cx ky cy cz de dj dm dk do dz ec eg er eh es ee et fi fj fk ' +
  'fr fo fm ga gb ge gg gh gi gn gp gm gw gq gr gd gl gt gf gu gy hk hm hn hr ' +
  'ht hu id im in io ie ir iq is il it jm je jo jp kz ke kg kh ki kn kr kw la ' +
  'lb lr ly lc li lk ls lt lu lv mo mf ma mc md mg mv mx mh mk ml mt mm me mn ' +
  'mp mz mr ms mq mu mw my yt na nc ne nf ng ni nu nl no np nr nz om pk pa pn ' +
  'pe ph pw pg pl pr kp pt py ps pf qa re ro ru rw sa sd sn sg gs sh sj sb sl ' +
  'sv sm so pm rs ss st sr sk si se sz sx sc sy tc td tg th tj tk tm tl to tt ' +
  'tn tr tv tw tz ug ua um uy us uz va vc ve vg vi vn vu wf ws ye za zm zw'
).split(' '))
export const countryCodes = [...codes]
const names = new Intl.DisplayNames(['ko'], { type: 'region' })

export function countryCode(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const code = value.trim().toLowerCase()
  return codes.has(code) ? code : null
}

export function countryName(code: string) {
  return names.of(code.toUpperCase()) ?? code
}

export function articleCountries(tags?: readonly string[] | null) {
  const result = new Set<string>()
  for (const tag of tags ?? []) {
    if (!tag.startsWith('country-')) continue
    const code = countryCode(tag.slice(8))
    if (code && tag === 'country-' + code) result.add(code)
  }
  return [...result]
}

export function countrySummary(tags?: readonly string[] | null) {
  return articleCountries(tags).map(countryName).join(', ') || '없음'
}

export function searchCountries(query: string, selected: string[]) {
  const term = query.trim().toLowerCase()
  if (!term) return []
  const english = new Intl.DisplayNames(['en'], { type: 'region' })
  const aliases: Record<string, string> = { au: '호주', gb: 'uk', us: 'usa', kr: '한국' }
  return [...codes].filter(code => !selected.includes(code) && (
    code === term || countryName(code).includes(term) ||
    english.of(code.toUpperCase())?.toLowerCase().includes(term) || aliases[code]?.includes(term)
  )).sort((a, b) => Number(b === term) - Number(a === term) || countryName(a).localeCompare(countryName(b), 'ko'))
}

export function countryStats(rows: { id: string; tags?: readonly string[] | null; published_at: string | null }[]) {
  // Archive order is newest first, but PostgreSQL can put null dates first.
  const stats = new Map<string, { code: string; name: string; count: number; latestId: string; dated: boolean }>()
  for (const row of rows) {
    for (const code of articleCountries(row.tags)) {
      const item = stats.get(code) ?? { code, name: countryName(code), count: 0, latestId: row.id, dated: false }
      item.count++
      if (!item.dated && row.published_at) {
        item.latestId = row.id
        item.dated = true
      }
      stats.set(code, item)
    }
  }
  return [...stats.values()]
}
