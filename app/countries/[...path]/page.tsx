import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArchiveView } from '@/components/ArchiveView'
import { loadArchivePage, loadCountryIndex } from '@/lib/articles'
import { countryCode, countryName } from '@/lib/countries'
import { createArchiveMetadata } from '@/lib/seo'

export const dynamicParams = false
export const dynamic = 'force-static'

type Props = { params: Promise<{ path: string[] }> }

export async function generateStaticParams() {
  const countries = await loadCountryIndex()
  // Next 16 static export requires a non-empty params list before the first tag is published.
  if (!countries.length) return [{ path: ['empty'] }]
  return countries.flatMap(({ code, pages }) => Array.from({ length: pages }, (_, index) => ({
    path: index === 0 ? [code] : [code, 'page', String(index + 1)],
  })))
}

function route(path: string[]) {
  const [code, segment, number] = path
  if (countryCode(code) !== code || !code) notFound()
  const page = path.length === 1 ? 1 : Number(number)
  if (path.length !== 1 && (path.length !== 3 || segment !== 'page' ||
    !Number.isSafeInteger(page) || page < 2 || String(page) !== number)) notFound()
  const name = countryName(code)
  const title = name + ' 기사' + (page > 1 ? ` · ${page}페이지` : '')
  return { code, name, page, title, basePath: '/countries/' + code }
}

export async function generateMetadata({ params }: Props) {
  const { path } = await params
  const { title, name } = route(path)
  return createArchiveMetadata({
    title: title + ' | FEEL THE DROP',
    description: name + ' 전자음악 뉴스, 공연과 릴리즈 소식을 확인하세요.',
    path: '/countries/' + path.join('/') + '/',
  })
}

export default async function CountryPage({ params }: Props) {
  const { path } = await params
  const { code, page, title, name, basePath } = route(path)
  const archive = await loadArchivePage({ tag: 'country-' + code, page })
  if (archive.error) throw new Error(archive.error)
  if (page > archive.totalPages) notFound()
  return <ArchiveView eyebrow={<Link href="/countries/" className="hover:text-black">← 국가별 기사</Link>}
    title={title} archive={archive} basePath={basePath} emptyMessage="게시된 기사가 없습니다."
    breadcrumbs={[{ name: '홈', path: '/' }, { name: '국가별 기사', path: '/countries/' },
      { name, path: basePath + '/' },
      ...(page > 1 ? [{ name: page + '페이지', path: '/' + ['countries', ...path].join('/') + '/' }] : [])]} />
}
