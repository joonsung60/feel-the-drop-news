import { hasArticleTag, KPOP_TAG } from '@/lib/article-tags'

const CATEGORY_COLORS: Record<string, string> = {
  페스티벌: 'bg-orange-500',
  릴리즈: 'bg-emerald-600',
  뉴스: 'bg-blue-600',
}

export function ArticleBadges({ category, tags, className = '' }: {
  category?: string | null
  tags?: readonly string[] | null
  className?: string
}) {
  const kpop = hasArticleTag(tags, KPOP_TAG)
  if (!category && !kpop) return null
  const badge = 'px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white'
  return (
    <div className={`flex flex-wrap items-center gap-1.5 ${className}`} style={{ fontFamily: 'var(--font-display), sans-serif' }}>
      {category && <span className={`${badge} ${CATEGORY_COLORS[category] ?? 'bg-gray-800'}`}>{category}</span>}
      {kpop && <span className={`${badge} bg-violet-700`}>KPOP</span>}
    </div>
  )
}
