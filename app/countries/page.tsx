import Link from 'next/link'
import { loadCountryIndex } from '@/lib/articles'
import { createArchiveMetadata } from '@/lib/seo'

export const metadata = createArchiveMetadata({
  title: '국가별 기사 | FEEL THE DROP',
  description: '국가별 전자음악 뉴스, 페스티벌, 릴리즈와 인터뷰를 찾아보세요.',
  path: '/countries/',
})

export default async function CountriesPage() {
  const countries = await loadCountryIndex()
  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <header className="mb-6 border-b-2 border-zinc-900 pb-3">
        <Link href="/archive/" className="text-sm font-medium text-zinc-500 hover:text-black">전체 기사</Link>
        <h1 className="mt-1 text-2xl font-bold">국가별 기사</h1>
      </header>
      {!countries.length && <p className="text-zinc-500">국가별로 분류된 기사가 아직 없습니다.</p>}
      <nav aria-label="국가별 기사" className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3">
        {countries.map(({ code, name, count }) => (
          <Link key={code} href={`/countries/${code}/`} prefetch={false}
            className="flex items-center justify-between gap-3 border-b border-zinc-200 py-4 font-medium hover:border-black">
            {name}<span className="shrink-0 text-sm tabular-nums text-zinc-500">{count}건</span>
          </Link>
        ))}
      </nav>
    </div>
  )
}
