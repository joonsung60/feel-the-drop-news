import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { ArchiveView } from '@/components/ArchiveView'
import { loadArchivePage, loadArchivePageParams } from '@/lib/articles'
import { KPOP_TAG, KPOP_MENU_LABEL, KPOP_PATH } from '@/lib/article-tags'
import { createArchiveMetadata } from '@/lib/seo'

export const dynamicParams = false
export const dynamic = 'force-static'

export async function generateStaticParams() {
  const pages = await loadArchivePageParams({ tag: KPOP_TAG })
  // Next.js 16.2.6 static export rejects an empty params array.
  // Generate a not-found sentinel, as in the existing feature archive.
  return (pages.length ? pages : [2]).map(page => ({ page: String(page) }))
}

export async function generateMetadata({ params }: {
  params: Promise<{ page: string }>
}): Promise<Metadata> {
  const { page } = await params
  return createArchiveMetadata({
    title: `KPOP x EDM · ${page}페이지 | FEEL THE DROP`,
    description: `KPOP과 전자음악이 만나는 기사 ${page}페이지입니다.`,
    path: `${KPOP_PATH}/page/${page}/`,
  })
}

export default async function KpopEdmArchivePage({ params }: {
  params: Promise<{ page: string }>
}) {
  const { page: value } = await params
  const page = Number(value)
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(page) || page < 2) notFound()
  const archive = await loadArchivePage({ tag: KPOP_TAG, page })
  if (page > archive.totalPages) notFound()
  return <ArchiveView eyebrow={KPOP_MENU_LABEL} title={`${KPOP_MENU_LABEL} · ${page}페이지`}
    archive={archive} basePath={KPOP_PATH} emptyMessage="게시된 기사가 없습니다."
    breadcrumbs={[{ name: '홈', path: '/' }, { name: KPOP_MENU_LABEL, path: KPOP_PATH + '/' },
      { name: `${page}페이지`, path: `${KPOP_PATH}/page/${page}/` }]} />
}
