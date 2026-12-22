import Link from 'next/link'
import { FeatureContents } from './FeatureContents'

type ArticleLink = { href: string; title: string }

function ArticleLinks({ title, links }: { title: string; links: ArticleLink[] }) {
  if (!links.length) return null
  return (
    <section className="border-t border-black pt-4">
      <h2 className="mb-2 text-lg font-bold tracking-tight">{title}</h2>
      <ul className="divide-y divide-neutral-200">
        {links.map((link) => (
          <li key={link.href}>
            <Link href={link.href} className="block py-3 text-sm font-medium leading-relaxed break-keep hover:underline underline-offset-4">
              {link.title}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function FeatureSidebar({ headings, series, seriesName, currentEpisode, related, highlights = [] }: {
  headings: { id: string; title: string }[]
  series: (ArticleLink & { episode: number; isCurrent: boolean })[]
  seriesName: string | null
  currentEpisode: number | null
  highlights?: ArticleLink[]
  related: ArticleLink[]
}) {
  const showContents = headings.length >= 2
  const showSeries = Boolean(seriesName) && currentEpisode !== null
  const hasArticles = showSeries || related.length > 0 || highlights.length > 0
  if (!showContents && !hasArticles) return null

  return (
    <aside aria-label="특집 기사 탐색" className={`min-w-0 space-y-7 lg:sticky lg:top-40 lg:self-start lg:max-h-[calc(100dvh-11rem)] lg:overflow-y-auto ${hasArticles ? '' : 'hidden lg:block'}`}>
      {showContents && <FeatureContents headings={headings} />}
      {showSeries && (
        <section className="border-t border-black pt-4" aria-label="연재 안내">
          <p className="mb-1 text-xs text-neutral-600">연재 · 현재 {currentEpisode}회</p>
          <h2 className="mb-2 text-lg font-bold tracking-tight">{seriesName}</h2>
          {series.length > 0 && (
            <ul aria-label="연재 회차" className="divide-y divide-neutral-200">
              {series.map(link => (
                <li key={link.href}>
                  {link.isCurrent ? (
                    <span aria-current="page" className="flex items-baseline gap-3 border-l-2 border-black bg-neutral-100 px-3 py-3 text-sm font-bold leading-relaxed break-keep">
                      <span className="shrink-0 text-xs">{link.episode}회</span>
                      <span>{link.title}<span className="ml-2 inline-block text-xs font-medium">읽는 중</span></span>
                    </span>
                  ) : <Link href={link.href} className="flex items-baseline gap-3 py-3 text-sm leading-relaxed break-keep hover:underline underline-offset-4">
                    <span className="shrink-0 text-xs text-neutral-600">{link.episode}회</span>
                    {link.title}
                  </Link>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <ArticleLinks title="다른 특집" links={related} />
      <Link href="/features/" className="flex items-center justify-between border-y border-neutral-300 py-3 text-sm font-bold hover:underline underline-offset-4">
        특집 전체 보기 <span aria-hidden="true">→</span>
      </Link>
      <ArticleLinks title="주요 기사" links={highlights} />
    </aside>
  )
}
