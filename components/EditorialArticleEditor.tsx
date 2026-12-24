'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CountryTagEditor } from '@/components/CountryTagEditor'
import { KPOP_TAG, hasArticleTag } from '@/lib/article-tags'
import { ArticleBadges } from '@/components/ArticleBadges'
import { ArticleRenderer } from '@/components/ArticleRenderer'
import {
  type ArticleBlockDocument,
  type ArticleContentBlock,
  isArticleImageDisplaySize,
  inlineToMarkdown,
  parseInlineMarkdown,
  projectBlocksToContent,
} from '@/lib/article-blocks'
import type { ArticleCoverImageMode } from '@/lib/article-cover'
import { EditorialUploadSession } from '@/lib/editorial-upload-session'
import { EDITOR_NAME } from '@/lib/site'
import Image from 'next/image'
import type { PressMetadata, PressReview } from '@/lib/press-release'

const pressImagePrefix = 'https://press.invalid/'

import { CATEGORY_NAV, matchesCategory } from '@/lib/taxonomy'
import { importFeatureManuscript } from '@/lib/feature-manuscript'
import { episodeTitle } from '@/lib/feature-title'

type EditorialArticleEditorProps = {
  initialCategory?: string
  articleId: string | null
  onClose: () => void
  onSaved: () => void
}

async function deleteEditorialUpload(path: string): Promise<boolean> {
  const response = await fetch('/api/admin/media', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storagePath: path }),
  }).catch(() => null)
  return Boolean(response?.ok)
}

const EMPTY_DOCUMENT: ArticleBlockDocument = {
  version: 1,
  blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }],
}

function newBlock(type: ArticleContentBlock['type']): ArticleContentBlock {
  if (type === 'heading') return { type, level: 2, content: [{ type: 'text', text: '' }] }
  if (type === 'list') return { type, ordered: false, items: [[{ type: 'text', text: '' }]] }
  if (type === 'image') return { type, src: 'https://', alt: '' }
  return { type, content: [{ type: 'text', text: '' }] }
}

export function EditorialArticleEditor({ articleId, initialCategory = '', onClose, onSaved }: EditorialArticleEditorProps) {
  const [title, setTitle] = useState('제목 없는 기사')
  const [category, setCategory] = useState(initialCategory)
  const featureCategory = category.trim() === '특집' || matchesCategory(category, 'features')
  const [isSeries, setIsSeries] = useState(false)
  const [seriesId, setSeriesId] = useState('')
  const [seriesName, setSeriesName] = useState('')
  const [episode, setEpisode] = useState('1')
  const [options, setOptions] = useState<{id: string; name: string}[]>([])
  const [listError, setListError] = useState(false)
  const [tags, setTags] = useState<string[]>([])
  const [genre, setGenre] = useState('')
  const [slug, setSlug] = useState('')
  const [coverImageMode, setCoverImageMode] = useState<Exclude<ArticleCoverImageMode, null>>('none')
  const [showCoverInArticle, setShowCoverInArticle] = useState(true)
  const [imageUrl, setImageUrl] = useState('')
  const [coverImagePath, setCoverImagePath] = useState<string | null>(null)
  const [autoLeadingImageUrl, setAutoLeadingImageUrl] = useState<string | null>(null)
  const [isPublished, setIsPublished] = useState(false)
  const [document, setDocument] = useState<ArticleBlockDocument>(EMPTY_DOCUMENT)
  const [markdown, setMarkdown] = useState('')
  const [loading, setLoading] = useState(Boolean(articleId))
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [press, setPress] = useState<PressMetadata | null>(null)
  const [pressReview, setPressReview] = useState<PressReview | null>(null)
  const [embargoUntil, setEmbargoUntil] = useState('')
  const uploadSession = useRef(new EditorialUploadSession())

  useEffect(() => {
    if (!articleId) return
    let cancelled = false
    fetch(`/api/admin/articles/${articleId}`)
      .then(async (response) => ({ response, data: await response.json().catch(() => ({})) }))
      .then(async ({ response, data }) => {
        if (cancelled) return
        if (!response.ok || data.error) throw new Error(data.error ?? '기사를 불러오지 못했습니다.')
        setTitle(episodeTitle(data.article.title, data.article.feature_series?.name, data.article.series_episode))
        setCategory(data.article.category ?? '')
        setIsSeries(Boolean(data.article.series_id))
        setSeriesId(data.article.series_id ?? '')
        setSeriesName(data.article.feature_series?.name ?? '')
        setEpisode(String(data.article.series_episode ?? 1))
        setGenre(data.article.genre ?? '')
        setTags(data.article.tags ?? [])
        setSlug(data.article.slug ?? '')
        setCoverImageMode(data.article.cover_image_mode ?? 'auto')
        setShowCoverInArticle(data.article.show_cover_in_article !== false)
        setImageUrl(data.article.image_url ?? '')
        setCoverImagePath(data.article.cover_image_path ?? null)
        setAutoLeadingImageUrl(data.leadingImageUrl ?? null)
        setIsPublished(Boolean(data.article.published))
        setDocument(data.contentBlocks)
        if (data.article.generation_key?.startsWith('press:') && !data.article.published) {
          const result = await fetch('/api/admin/press/' + articleId)
          const detail = await result.json()
          if (!result.ok) throw new Error(detail.error ?? '보도자료 조회 실패')
          if (cancelled) return
          setPress(detail.metadata)
          setPressReview(data.article.press_review)
          setEmbargoUntil(data.article.embargo_until ?? '')
        }
      })
      .catch((reason) => { if (!cancelled) setError(String(reason)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [articleId])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!dirty) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    void uploadSession.current.reconcile(document, coverImagePath, deleteEditorialUpload)
  }, [document, coverImagePath])

  useEffect(() => {
    if (!isSeries || !featureCategory) return
    const controller = new AbortController()
    fetch('/api/admin/articles/series', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (!controller.signal.aborted) {
          setOptions(data.series)
          setListError(false)
        }
      }).catch(() => { if (!controller.signal.aborted) setListError(true) })
    return () => controller.abort()
  }, [isSeries, featureCategory])
  const projectedContent = useMemo(() => projectBlocksToContent(document), [document])
  const pressImages = press?.assets.filter(asset => asset.image) ?? []
  const previewUrl = (url: string) => press && url.startsWith(pressImagePrefix)
    ? window.location.origin + '/api/admin/press/' + articleId + '?asset=' + encodeURIComponent(url.slice(pressImagePrefix.length))
    : url
  const selectPressImage = (value: string) => pressImages.find(asset => pressImagePrefix + asset.id === value)
  const changeDocument = (next: ArticleBlockDocument) => {
    setDocument(next)
    setDirty(true)
  }
  const importManuscript = () => {
    if (!markdown.trim()) return
    const imported = importFeatureManuscript(markdown)
    if (imported.title) setTitle(imported.title)
    changeDocument(imported.contentBlocks)
    setError('')
    setMarkdown('')
  }
  const changeBlock = (index: number, block: ArticleContentBlock) => {
    changeDocument({ ...document, blocks: document.blocks.map((value, position) => position === index ? block : value) })
  }
  const moveBlock = (index: number, offset: number) => {
    const target = index + offset
    if (target < 0 || target >= document.blocks.length) return
    const blocks = [...document.blocks]
    ;[blocks[index], blocks[target]] = [blocks[target], blocks[index]]
    changeDocument({ ...document, blocks })
  }
  const insertImageBlock = (index: number) => {
    const blocks = [...document.blocks]
    blocks.splice(index, 0, newBlock('image'))
    changeDocument({ ...document, blocks })
  }
  const uploadImage = async (file: File, onUploaded: (upload: { publicUrl: string; storagePath: string }) => void) => {
    setUploading(true)
    setError('')
    try {
      const form = new FormData()
      form.set('file', file)
      const response = await fetch('/api/admin/media', { method: 'POST', body: form })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.error) throw new Error(data.error ?? '이미지를 업로드하지 못했습니다.')
      uploadSession.current.register(data.storagePath)
      onUploaded(data)
      setDirty(true)
    } catch (reason) {
      setError(String(reason))
    } finally {
      setUploading(false)
    }
  }
  const requestClose = async () => {
    if (dirty && !window.confirm('저장하지 않은 변경이 있습니다. 닫을까요?')) return
    await uploadSession.current.abandon(deleteEditorialUpload)
    onClose()
  }
  const activeSeriesName = featureCategory && isSeries
    ? (options.find(item => item.id === seriesId)?.name ?? seriesName).trim()
    : null
  const headline = episodeTitle(title, activeSeriesName, Number(episode))
  const save = async () => {
    if (markdown.trim()) {
      setError('입력한 원고를 먼저 제목·본문으로 가져온 뒤 저장하세요.')
      return
    }
    const saveSeries = isSeries && featureCategory
    if (saveSeries && ((!seriesId && !seriesName.trim()) || !Number.isSafeInteger(Number(episode)) || Number(episode) < 1)) {
      setError('연재를 선택하거나 새 이름을 입력하고 1 이상의 정수 회차를 지정하세요.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const response = await fetch(articleId ? `/api/admin/articles/${articleId}` : '/api/admin/articles', {
        method: articleId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: headline,
          category: category || null,
          seriesId: saveSeries && seriesId ? seriesId : null,
          newSeriesName: saveSeries && !seriesId ? seriesName.trim() : null,
          seriesEpisode: saveSeries ? Number(episode) : null,
          genre: genre || null,
          tags,
          slug: slug || null,
          coverImageMode,
          showCoverInArticle,
          imageUrl: imageUrl || null,
          coverImagePath,
          contentBlocks: document,
          ...(pressReview ? { pressReview, embargoUntil: embargoUntil.trim() || null } : {}),
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.error) throw new Error(data.error ?? '저장하지 못했습니다.')
      await uploadSession.current.finishSave(document, coverImagePath, deleteEditorialUpload)
      setDirty(false)
      onSaved()
      onClose()
    } catch (reason) {
      setError(String(reason))
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <div className="fixed inset-0 z-50 bg-white p-8">에디터를 불러오는 중...</div>

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-gray-100 p-4 md:p-8">
      <div className="mx-auto max-w-5xl rounded bg-white p-5 shadow-xl md:p-8">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b pb-4">
          <h2 className="text-xl font-bold">기사 에디터</h2>
          <div className="flex gap-2">
            <button type="button" onClick={() => setShowPreview(true)} className="rounded border px-4 py-2 text-sm font-semibold">Preview</button>
            <button type="button" onClick={save} disabled={saving} className="rounded bg-black px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? '저장 중...' : '저장'}</button>
            <button type="button" onClick={() => void requestClose()} className="rounded border px-4 py-2 text-sm font-semibold">닫기</button>
          </div>
        </div>
        {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

        <div className="mb-6 space-y-3">
          <label className="block text-sm font-semibold">{featureCategory && isSeries ? '개별 기사 제목' : '기사 제목'}
            <input value={title} onChange={(event) => { setTitle(event.target.value); setDirty(true) }} className="mt-1 w-full rounded border p-3 text-xl font-bold" />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <datalist id="editor-categories">{Array.from(new Set([...CATEGORY_NAV.map(item => item.label), '특집'])).map(label => <option key={label} value={label} />)}</datalist>
            <input list="editor-categories" aria-label="카테고리" value={category} onChange={(event) => { setCategory(event.target.value); setDirty(true) }} placeholder="category" className="rounded border p-3" />
            <input value={genre} onChange={(event) => { setGenre(event.target.value); setDirty(true) }} placeholder="genre" className="rounded border p-3" />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={hasArticleTag(tags, KPOP_TAG)} onChange={(event) => {
              setTags(current => event.target.checked ? [...new Set([...current, KPOP_TAG])] : current.filter(tag => tag !== KPOP_TAG))
              setDirty(true)
            }} />
            KPOP x EDM
          </label>
          <CountryTagEditor tags={tags} onChange={next => { setTags(next); setDirty(true) }} />
          {featureCategory && <fieldset className="space-y-3 rounded border p-4">
            <legend className="px-1 text-sm font-semibold">특집 구성</legend>
            <div className="flex gap-4 text-sm">
              <label><input name="feature-kind" type="radio" checked={!isSeries} onChange={() => { setIsSeries(false); setDirty(true) }} /> 단독 특집</label>
              <label><input name="feature-kind" type="radio" checked={isSeries} onChange={() => { setIsSeries(true); setDirty(true) }} /> 연재 특집</label>
            </div>
            {isSeries && <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">연재명
                <select value={seriesId} onChange={event => { setSeriesId(event.target.value); setSeriesName(''); setDirty(true) }} className="mt-1 w-full rounded border p-2">
                  <option value="">새 연재</option>
                  {seriesId && !options.some(item => item.id === seriesId) && <option value={seriesId}>{seriesName || '현재 연재'}</option>}
                  {options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label className="text-sm">회차
                <input type="number" min="1" step="1" value={episode} onChange={event => { setEpisode(event.target.value); setDirty(true) }} className="mt-1 w-full rounded border p-2" />
              </label>
              {!seriesId && <label className="text-sm">새 연재 이름
                <input maxLength={100} value={seriesName} onChange={event => { setSeriesName(event.target.value); setDirty(true) }} className="mt-1 w-full rounded border p-2" />
              </label>}
              {listError && <p className="text-sm text-red-600">기존 연재 목록을 불러오지 못했습니다.</p>}
            </div>}
          </fieldset>}
          <ArticleBadges category={category} tags={tags} />
          <input value={slug} disabled={isPublished} onChange={(event) => { setSlug(event.target.value); setDirty(true) }} placeholder="slug (비우면 ID route 사용)" className="w-full rounded border p-3 disabled:bg-gray-100" aria-label="기사 slug" />
          {press && pressReview && <fieldset className="space-y-3 rounded border p-4">
            <legend className="px-1 font-semibold">보도자료 · 참고 정보</legend>
            <p className="text-sm text-gray-600">{press.subject || 'Gmail 보도자료'}</p>
            {Boolean(press.errors?.length) && <p className="text-sm text-red-600">자료 처리 오류가 있습니다. Gmail 원본을 확인하세요.</p>}
            {press.links.length > 0 && <details className="text-sm"><summary>자료 링크 ({press.links.length})</summary><ul className="break-all">{press.links.map(link => <li key={link}>{link}</li>)}</ul></details>}
            <label className="block text-sm">자료 제공처<input className="block w-full rounded border p-2" value={pressReview.provider} onChange={event => { setPressReview({ ...pressReview, provider: event.target.value }); setDirty(true) }} /></label>
            {press.embargoHint && <p className="whitespace-pre-wrap text-sm">원문 엠바고 정보 · {press.embargoHint}</p>}
            <p className="text-sm">엠바고 정보 · {pressReview.embargoKnown ? embargoUntil || '없음' : '미확인'}</p>
            <label className="block text-sm">엠바고 시각 (선택, ISO 8601, 시간대 포함)<input className="block w-full rounded border p-2" placeholder="2026-12-31T09:00:00+09:00" value={embargoUntil} onChange={event => { setEmbargoUntil(event.target.value); setPressReview({ ...pressReview, embargoKnown: Boolean(event.target.value.trim()) }); setDirty(true) }} /></label>
            <p className="text-sm">자료 및 이미지 사용 권한 · {pressReview.rightsConfirmed ? '확인 기록 있음' : '확인 기록 없음'}</p>
            <p className="text-sm text-gray-600">최종 발행은 Telegram에서 승인합니다.</p>
          </fieldset>}
          <fieldset className="rounded border p-4">
            <legend className="px-1 text-sm font-semibold">대표 이미지</legend>
            <div className="flex flex-wrap gap-4 text-sm">
              {(press ? [['none', '대표 이미지 없음'], ['custom', '보도자료 이미지 선택']] : [['auto', '원문 이미지 자동 사용'], ['none', '대표 이미지 없음'], ['custom', '직접 업로드 / 외부 URL']]).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2"><input type="radio" checked={coverImageMode === value} onChange={() => { setCoverImageMode(value as Exclude<ArticleCoverImageMode, null>); setDirty(true) }} />{label}</label>
              ))}
            </div>
            {coverImageMode === 'custom' && press && pressReview && <div className="mt-3 space-y-2">
              <select className="w-full rounded border p-2" value={imageUrl} onChange={event => {
                setImageUrl(event.target.value); setCoverImagePath(null); setDirty(true)
                setPressReview({ ...pressReview, coverCredit: selectPressImage(event.target.value)?.credit ?? '', rightsConfirmed: false })
              }}>
                <option value="">이미지 선택</option>
                {pressImages.map(asset => <option key={asset.id} value={pressImagePrefix + asset.id}>{asset.name}</option>)}
              </select>
              <input className="w-full rounded border p-2" placeholder="대표 이미지 크레딧" value={pressReview.coverCredit} onChange={event => { setPressReview({ ...pressReview, coverCredit: event.target.value }); setDirty(true) }} />
              {imageUrl.startsWith(pressImagePrefix) && <Image unoptimized src={previewUrl(imageUrl)} alt="보도자료 대표 이미지" width={320} height={192} className="max-h-48 w-auto object-contain" />}
            </div>}
            {coverImageMode === 'custom' && !press && <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
              <input value={imageUrl} onChange={(event) => { setImageUrl(event.target.value); setCoverImagePath(null); setDirty(true) }} placeholder="https://..." className="rounded border p-2" aria-label="대표 이미지 URL" />
              <label className="rounded border px-3 py-2 text-center text-sm font-semibold">{uploading ? '업로드 중...' : 'PC에서 업로드'}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={uploading} className="sr-only" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadImage(file, (upload) => { setImageUrl(upload.publicUrl); setCoverImagePath(upload.storagePath) }) }} /></label>
            </div>}
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={showCoverInArticle}
                disabled={coverImageMode === 'none'}
                onChange={(event) => { setShowCoverInArticle(event.target.checked); setDirty(true) }}
              />
              기사 본문 상단에도 대표 이미지 표시
            </label>
          </fieldset>
        </div>

        <section className="mb-8 rounded border bg-gray-50 p-4">
          <h3 className="mb-2 font-semibold">전체 원고 가져오기</h3>
          <p className="mb-3 text-sm text-gray-600">일반 텍스트 또는 Markdown 원고를 붙여넣으세요. 첫 줄이 # 제목이면 기사 제목으로 가져옵니다. 가져온 본문은 아래에서 직접 수정할 수 있습니다.</p>
          <textarea aria-label="전체 원고" value={markdown} onChange={(event) => { setMarkdown(event.target.value); setDirty(true) }} className="h-36 w-full rounded border bg-white p-3 font-mono text-sm" placeholder={'# 기사 제목\n\n완성된 원고 전체를 붙여넣으세요.'} />
          <div className="mt-2 flex flex-wrap gap-2">
            <label className="cursor-pointer rounded border bg-white px-3 py-2 text-sm font-semibold">TXT / Markdown 파일 선택<input type="file" accept=".txt,.md,text/plain,text/markdown" className="sr-only" onChange={async (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              try {
                setMarkdown(await file.text())
                setDirty(true)
                setError('')
              } catch {
                setError('원고 파일을 읽지 못했습니다. UTF-8 텍스트 또는 Markdown 파일을 선택하세요.')
              }
            }} /></label>
            <button type="button" disabled={!markdown.trim()} onClick={importManuscript} className="rounded border bg-white px-3 py-2 text-sm font-semibold disabled:opacity-40">제목·본문으로 가져오기</button>
          </div>
        </section>

        <div className="space-y-4">
          <button type="button" onClick={() => insertImageBlock(0)} className="rounded border px-3 py-2 text-sm">문서 맨 처음에 이미지 추가</button>
          {document.blocks.map((block, index) => (
            <div key={index} className="rounded border p-4">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <select value={block.type} onChange={(event) => changeBlock(index, newBlock(event.target.value as ArticleContentBlock['type']))} className="rounded border px-2 py-1 text-sm">
                  <option value="paragraph">문단</option><option value="heading">제목</option><option value="list">목록</option><option value="blockquote">인용</option><option value="attribution">출처</option><option value="image">외부 이미지</option>
                </select>
                {block.type === 'heading' && <select value={block.level} onChange={(event) => changeBlock(index, { ...block, level: Number(event.target.value) as 2 | 3 })} className="rounded border px-2 py-1 text-sm"><option value={2}>H2</option><option value={3}>H3</option></select>}
                {block.type === 'list' && <select value={block.ordered ? 'ordered' : 'unordered'} onChange={(event) => changeBlock(index, { ...block, ordered: event.target.value === 'ordered' })} className="rounded border px-2 py-1 text-sm"><option value="unordered">Unordered</option><option value="ordered">Ordered</option></select>}
                <button type="button" onClick={() => moveBlock(index, -1)} disabled={index === 0} className="rounded border px-2 py-1 text-sm">위</button>
                <button type="button" onClick={() => moveBlock(index, 1)} disabled={index === document.blocks.length - 1} className="rounded border px-2 py-1 text-sm">아래</button>
                <button type="button" onClick={() => insertImageBlock(index)} className="rounded border px-2 py-1 text-sm">위에 이미지</button>
                <button type="button" onClick={() => insertImageBlock(index + 1)} className="rounded border px-2 py-1 text-sm">아래에 이미지</button>
                <button type="button" onClick={() => changeDocument({ ...document, blocks: document.blocks.filter((_, position) => position !== index) })} className="rounded border border-red-300 px-2 py-1 text-sm text-red-600">삭제</button>
              </div>
              {block.type === 'image' ? <div className="grid gap-2 sm:grid-cols-2">
                {featureCategory && <label className="flex items-center gap-2 text-sm font-medium sm:col-span-2">
                  표시 크기
                  <select className="rounded border p-2" value={block.displaySize ?? 'full'} onChange={event => {
                    const size = event.target.value
                    if (isArticleImageDisplaySize(size)) changeBlock(index, { ...block, displaySize: size })
                  }}>
                    <option value="full">전체 너비</option>
                    <option value="medium">중간 너비 (최대 480px)</option>
                    <option value="small">작은 너비 (최대 360px)</option>
                  </select>
                </label>}
                {press ? <>
                <select value={block.src} className="rounded border p-2" onChange={event => { const asset = selectPressImage(event.target.value); changeBlock(index, { ...block, src: event.target.value, alt: '보도자료 제공 이미지', credit: asset?.credit ?? '', storagePath: undefined }) }}>
                  <option value="">이미지 선택</option>{pressImages.map(asset => <option key={asset.id} value={pressImagePrefix + asset.id}>{asset.name}</option>)}
                </select>
                {block.src.startsWith(pressImagePrefix) && <Image unoptimized src={previewUrl(block.src)} alt={block.alt} width={240} height={128} className="max-h-32 w-auto object-contain" />}
              </> : <input value={block.src} onChange={(event) => changeBlock(index, { ...block, src: event.target.value, storagePath: undefined })} aria-label="이미지 URL" className="rounded border p-2" />}
                <input value={block.alt} onChange={(event) => changeBlock(index, { ...block, alt: event.target.value })} aria-label="이미지 alt" className="rounded border p-2" /><input value={block.caption ?? ''} onChange={(event) => changeBlock(index, { ...block, caption: event.target.value || undefined })} aria-label="이미지 caption" placeholder="caption" className="rounded border p-2" /><input value={block.credit ?? ''} onChange={(event) => changeBlock(index, { ...block, credit: event.target.value || undefined })} aria-label="이미지 credit" placeholder="credit" className="rounded border p-2" />{!press && <label className="rounded border px-3 py-2 text-center text-sm font-semibold">{uploading ? '업로드 중...' : 'PC 이미지 업로드'}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={uploading} className="sr-only" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadImage(file, (upload) => changeBlock(index, { ...block, src: upload.publicUrl, storagePath: upload.storagePath })) }} /></label>}</div>
                : block.type === 'list' ? <textarea value={block.items.map(inlineToMarkdown).join('\n')} onChange={(event) => changeBlock(index, { ...block, items: event.target.value.split('\n').map(parseInlineMarkdown) })} className="h-28 w-full rounded border p-3" aria-label="목록 항목" />
                : <textarea value={inlineToMarkdown(block.content)} onChange={(event) => changeBlock(index, { ...block, content: parseInlineMarkdown(event.target.value) })} className="h-28 w-full rounded border p-3" aria-label={`${block.type} 내용`} />}
              {block.type !== 'image' && <p className="mt-1 text-xs text-gray-500">링크: [표시할 글](https://example.com)</p>}
            </div>
          ))}
        </div>
        <button type="button" onClick={() => changeDocument({ ...document, blocks: [...document.blocks, newBlock('paragraph')] })} className="mt-4 rounded border px-4 py-2 text-sm font-semibold">Block 추가</button>
      </div>

      {showPreview && (
        <div className="fixed inset-0 z-[60] overflow-y-auto bg-black/60 p-4 md:p-8">
          <div className="mx-auto max-w-[1280px] bg-white p-6 md:p-10">
            <div className="mb-6 flex justify-end"><button type="button" onClick={() => setShowPreview(false)} className="rounded border px-4 py-2 font-semibold">닫기</button></div>
            <article className="max-w-[720px]">
              <ArticleBadges category={category} tags={tags} className="mb-4" />
              {activeSeriesName && <p className="mb-2 text-sm font-semibold text-neutral-600">{activeSeriesName} · {episode}회</p>}
              <h1 className="mb-4 text-2xl font-black leading-tight tracking-tight sm:text-3xl md:text-4xl">{headline}</h1>
              <div className="mb-8 border-b border-gray-200 pb-4 text-sm text-gray-500">기사 · 편집 <span className="font-medium text-gray-800">{EDITOR_NAME}</span></div>
              <ArticleRenderer content={projectedContent} contentBlocks={press ? { ...document, blocks: document.blocks.map(block => block.type === 'image' ? { ...block, src: previewUrl(block.src) } : block) } : document} leadingImageUrl={!showCoverInArticle || coverImageMode === 'none' ? null : coverImageMode === 'custom' ? previewUrl(imageUrl) : autoLeadingImageUrl} />
            </article>
          </div>
        </div>
      )}
    </div>
  )
}
