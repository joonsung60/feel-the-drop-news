import { createHash } from 'node:crypto'
import type { ArticleBlockDocument, ArticleContentBlock } from './article-blocks'

export const PRESS_BUCKET = 'press-assets'
export const PRESS_PREFIX = 'press:'
const PRIVATE_ORIGIN = 'https://press.invalid/'

export type PressAsset = {
  id: string
  name: string
  path: string
  mime: string
  size: number
  credit: string
  description?: string
  image: boolean
}

export type PressMetadata = {
  threadId: string
  messageIds: string[]
  subject: string
  receivedAt?: string | null
  provider: string
  links: string[]
  embargoHint: string
  embargoKnown: boolean
  embargoUntil: string | null
  assets: PressAsset[]
  errors?: string[]
}

export type PressReview = {
  provider: string
  coverCredit: string
  embargoKnown: boolean
  rightsConfirmed: boolean
}

export function isPressKey(key: unknown): key is string {
  return typeof key === 'string' && /^press:[0-9a-f-]{36}$/i.test(key)
}

export function pressSourceId(key: string): string {
  return key.slice(PRESS_PREFIX.length)
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function privateImageUrl(asset: PressAsset): string {
  return PRIVATE_ORIGIN + asset.id
}

export function privateImageId(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith(PRIVATE_ORIGIN)) return null
  const id = url.slice(PRIVATE_ORIGIN.length)
  return /^[0-9a-f]{64}$/.test(id) ? id : null
}

export function pressAttribution(document: ArticleBlockDocument, review: PressReview): ArticleBlockDocument {
  const blocks = document.blocks.filter(block => !(block.type === 'attribution' &&
    block.content.some(inline => inline.type === 'text' && /^(자료 제공|대표 이미지 제공) ·/.test(inline.text))))
  if (review.provider.trim()) blocks.push({ type: 'attribution', content: [{ type: 'text', text: '자료 제공 · ' + review.provider.trim() }] })
  if (review.coverCredit.trim()) blocks.push({ type: 'attribution', content: [{ type: 'text', text: '대표 이미지 제공 · ' + review.coverCredit.trim() }] })
  return { version: 1, blocks }
}

export function layoutPressImages(document: ArticleBlockDocument, assets: PressAsset[]) {
  const images = assets.filter(asset => asset.image)
  const rank = (asset: PressAsset) => /cover|album|artwork|poster|앨범|커버|포스터/i.test(asset.name + ' ' + (asset.description ?? '')) ? 0
    : /artist|portrait|profile|아티스트|프로필/i.test(asset.name + ' ' + (asset.description ?? '')) ? 1 : 2
  images.sort((a, b) => rank(a) - rank(b))
  const cover = images.shift() ?? null
  const blocks: ArticleContentBlock[] = document.blocks.filter(block => block.type !== 'image')
  for (const asset of images) {
    blocks.push({ type: 'image', src: privateImageUrl(asset), alt: '보도자료 제공 이미지', credit: asset.credit })
  }
  return { cover, document: { version: 1 as const, blocks } }
}

export function selectedPressAssets(document: ArticleBlockDocument, cover: string | null, metadata: PressMetadata): PressAsset[] {
  const urls = [...(cover ? [cover] : []), ...document.blocks.flatMap(block => block.type === 'image' ? [block.src] : [])]
  const selected = new Map<string, PressAsset>()
  for (const url of urls) {
    const id = privateImageId(url)
    const asset = metadata.assets.find(candidate => candidate.id === id && candidate.image)
    if (!asset) throw new Error('보도자료에 등록된 비공개 이미지만 선택할 수 있습니다.')
    selected.set(asset.id, asset)
  }
  return [...selected.values()]
}

export function pressRevision(updatedAt: string | null): string {
  return sha256(updatedAt ?? '').slice(0, 16)
}
