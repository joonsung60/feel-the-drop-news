import Link from 'next/link'
import { ArticleCard } from '@/components/ArticleCard'
import { loadCountryHub } from '@/lib/articles'
import { createArchiveMetadata } from '@/lib/seo'
import { getArticlePath } from '@/lib/site'

export const metadata = createArchiveMetadata({
  title: '국가별 뉴스 | FEEL THE DROP',
  description: '대한민국과 세계 각국의 전자음악 뉴스, 페스티벌, 릴리즈와 인터뷰를 만나보세요.',
  path: '/countries/',
})

function Flag({ code }: { code: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={`https://flagcdn.com/w80/${code}.png`} alt="" width={40} height={27}
      className="h-auto w-8 shrink-0 ring-1 ring-black/10" />
  )
}

export default async function CountriesPage() {
  const { korea, overseas, others } = await loadCountryHub()
  return (
    <div className="mx-auto max-w-[1280px] px-4 py-6 md:px-6 md:py-8 lg:px-8">
      <header className="mb-6 flex items-center justify-between border-b-2 border-black pb-3">
        <h1 className="text-2xl font-black tracking-tight md:text-3xl">국가별 뉴스</h1>
        <Link href="/archive/" className="text-sm font-medium text-gray-500 hover:text-black">전체 기사 →</Link>
      </header>

      <section aria-label="대한민국 뉴스" className="mb-12 md:mb-16">
        <div className="mb-5 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-3 text-xl font-extrabold md:text-2xl">
            <Flag code="kr" />
            {korea.count ? <Link href="/countries/kr/" className="hover:text-[#0052D4]">{korea.name}</Link> : korea.name}
            <span className="text-sm font-semibold tabular-nums text-[#0052D4]">{korea.count}건</span>
          </h2>
          {korea.count > 0 && (
            <Link href="/countries/kr/" className="text-sm font-semibold hover:text-[#0052D4]">전체 보기 →</Link>
          )}
        </div>
        {korea.count ? (
          <div className="grid gap-x-6 gap-y-7 md:grid-cols-3">
            {korea.articles.map(article => <ArticleCard key={article.id} article={article} />)}
          </div>
        ) : <p className="text-sm text-gray-500">아직 대한민국 기사가 없습니다.</p>}
      </section>

      {overseas.length > 0 && (
        <section aria-labelledby="overseas" className="mb-12 md:mb-16">
          <h2 id="overseas" className="border-b-2 border-black pb-3 text-xl font-extrabold">해외 뉴스</h2>
          <div className="grid gap-x-8 sm:grid-cols-2 lg:grid-cols-3">
            {overseas.map(({ code, name, count, articles }) => (
              <section key={code} className="min-w-0 border-b border-gray-200 py-6">
                <h3>
                  <Link href={`/countries/${code}/`} prefetch={false}
                    className="flex items-center gap-3 text-lg font-bold hover:text-[#0052D4]">
                    <Flag code={code} />
                    {name}
                    <span className="ml-auto shrink-0 text-sm font-medium tabular-nums text-gray-500">{count}건 →</span>
                  </Link>
                </h3>
                <ul className="mt-3 divide-y divide-gray-100">
                  {articles.map(article => (
                    <li key={article.id}>
                      <Link href={getArticlePath(article)} prefetch={false}
                        className="block py-2 text-sm font-medium leading-relaxed text-gray-800 hover:text-[#0052D4]">
                        <span className="line-clamp-2 break-words">{article.title}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </section>
      )}

      {others.length > 0 && (
        <section aria-labelledby="others">
          <h2 id="others" className="border-b-2 border-black pb-3 text-xl font-extrabold">기타 국가</h2>
          <nav aria-label="기타 국가" className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3">
            {others.map(({ code, name, count }) => (
              <Link key={code} href={`/countries/${code}/`} prefetch={false}
                className="flex items-center justify-between gap-3 border-b border-zinc-200 py-4 font-medium hover:border-black">
                {name}<span className="shrink-0 text-sm tabular-nums text-zinc-500">{count}건</span>
              </Link>
            ))}
          </nav>
        </section>
      )}
    </div>
  )
}
