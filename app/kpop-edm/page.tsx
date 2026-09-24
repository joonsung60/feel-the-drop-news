import { ArchiveView } from '@/components/ArchiveView'
import { loadArchivePage } from '@/lib/articles'
import { KPOP_TAG, KPOP_MENU_LABEL, KPOP_PATH } from '@/lib/article-tags'
import { createArchiveMetadata } from '@/lib/seo'

export const metadata = createArchiveMetadata({
  title: 'KPOP x EDM | FEEL THE DROP',
  description: 'KPOP과 전자음악이 만나는 릴리즈, 뉴스, 인터뷰를 확인하세요.',
  path: '/kpop-edm/',
})

export default async function KpopEdmPage() {
  const archive = await loadArchivePage({ tag: KPOP_TAG, page: 1 })
  return <ArchiveView eyebrow="KPOP x EDM" title={KPOP_MENU_LABEL} archive={archive}
    basePath={KPOP_PATH} emptyMessage="KPOP x EDM에 게시된 기사가 아직 없습니다."
    breadcrumbs={[{ name: '홈', path: '/' }, { name: KPOP_MENU_LABEL, path: KPOP_PATH + '/' }]} />
}
