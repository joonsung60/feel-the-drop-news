import { parseLegacyArticleBody } from '@/lib/article-body'
import {
  type ArticleBlockDocument,
  type ArticleInline,
  validateArticleBlockDocument,
} from '@/lib/article-blocks'

type ArticleRendererProps = {
  content: string
  enableHeadingAnchors?: boolean
  contentBlocks?: unknown | null
  leadingImageUrl?: string | null
}

const featureCaptionClass = 'border-b border-neutral-200 bg-white px-1 pt-3 pb-4 text-sm leading-relaxed text-neutral-700 break-keep [overflow-wrap:anywhere]'

const imageWidthClass = {
  full: '',
  medium: ' mx-auto w-full max-w-[480px]',
  small: ' mx-auto w-full max-w-[360px]',
}

function InlineContent({ content }: { content: ArticleInline[] }) {
  return content.map((inline, index) => {
    if (inline.type === 'link') return (
      <a key={index} href={inline.href} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-2">
        {inline.text}
      </a>
    )
    if (inline.type === 'strong') return <strong key={index}><InlineContent content={inline.content} /></strong>
    if (inline.type === 'emphasis') return <em key={index}><InlineContent content={inline.content} /></em>
    return inline.text
  })
}

function headingText(content: ArticleInline[]): string {
  return content.map(inline => 'text' in inline ? inline.text : headingText(inline.content)).join('')
}

function headingId(index: number) {
  return `feature-section-${index + 1}`
}

export function getFeatureHeadings(contentBlocks: unknown) {
  const result = validateArticleBlockDocument(contentBlocks)
  if (!result.ok) return []
  return result.document.blocks.flatMap((block, index) => {
    if (block.type !== 'heading') return []
    const title = headingText(block.content).trim()
    return title ? [{ id: headingId(index), title, level: block.level }] : []
  })
}

function BlockDocumentRenderer({ document, anchorOffset }: { document: ArticleBlockDocument; anchorOffset?: number }) {
  const leadingImageIndex = document.blocks.findIndex((block) => block.type === 'image')
  return (
    <div className="text-[17px] leading-[1.9] text-[#0A0A0A] space-y-5">
      {document.blocks.map((block, index) => {
        if (block.type === 'image') return (
          <figure key={index} className={`my-8 overflow-hidden bg-gray-100${imageWidthClass[block.displaySize ?? 'full']}`}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={block.src} alt={block.alt} loading={index === leadingImageIndex ? 'eager' : 'lazy'} decoding="async" className="w-full h-auto object-cover" />
            {(block.caption || block.credit || (block.alt && block.caption === undefined && block.credit === undefined)) && (
              <figcaption className={anchorOffset !== undefined ? featureCaptionClass : "mt-2 text-sm text-gray-500 px-1"}>
                {anchorOffset !== undefined ? [block.caption || (block.credit ? '' : block.alt), block.credit].filter(Boolean).join(' · ') : <>{block.caption || block.alt}{block.caption && block.credit ? ' · ' : ''}{block.credit}</>}
              </figcaption>
            )}
          </figure>
        )
        if (block.type === 'heading') {
          const id = anchorOffset === undefined ? undefined : headingId(index - anchorOffset)
          const children = <InlineContent content={block.content} />
          return block.level === 2
            ? <h2 key={index} id={id} className={`pt-5 text-2xl font-black leading-tight ${id ? 'scroll-mt-44 lg:scroll-mt-40' : ''}`}>{children}</h2>
            : <h3 key={index} id={id} className={`pt-3 text-xl font-bold leading-tight ${id ? 'scroll-mt-44 lg:scroll-mt-40' : ''}`}>{children}</h3>
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul'
          return <Tag key={index} className={`space-y-2 pl-6 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
            {block.items.map((item, itemIndex) => <li key={itemIndex}><InlineContent content={item} /></li>)}
          </Tag>
        }
        if (block.type === 'blockquote') return (
          <blockquote key={index} className="border-l-4 border-gray-300 pl-5 italic text-gray-700">
            <InlineContent content={block.content} />
          </blockquote>
        )
        if (block.type === 'attribution') return <p key={index}><em><InlineContent content={block.content} /></em></p>
        return <p key={index}><InlineContent content={block.content} /></p>
      })}
    </div>
  )
}

export function ArticleRenderer({ content, contentBlocks, leadingImageUrl, enableHeadingAnchors }: ArticleRendererProps) {
  if (contentBlocks !== null && contentBlocks !== undefined) {
    const validated = validateArticleBlockDocument(contentBlocks)
    if (validated.ok) {
      const normalizedLeadingImageUrl = leadingImageUrl?.trim()
      const document = normalizedLeadingImageUrl &&
        !validated.document.blocks.some((block) => block.type === 'image' && block.src === normalizedLeadingImageUrl)
        ? {
            ...validated.document,
            blocks: [
              { type: 'image' as const, src: normalizedLeadingImageUrl, alt: '' },
              ...validated.document.blocks,
            ],
          }
        : validated.document
      const anchorOffset = enableHeadingAnchors ? document.blocks.length - validated.document.blocks.length : undefined
      return <BlockDocumentRenderer document={document} anchorOffset={anchorOffset} />
    }
  }

  const blocks = parseLegacyArticleBody(content, leadingImageUrl)
  const leadingImageIndex = blocks.findIndex((block) => block.type === 'image')

  return (
    <div className="text-[17px] leading-[1.9] text-[#0A0A0A] space-y-5">
      {blocks.map((block, index) => {
        if (block.type === 'image') {
          return (
            <figure key={index} className="my-8 overflow-hidden bg-gray-100">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={block.src}
                alt={block.alt}
                loading={index === leadingImageIndex ? 'eager' : 'lazy'}
                decoding="async"
                className="w-full h-auto object-cover"
              />
              {block.alt && (
                <figcaption className={enableHeadingAnchors ? featureCaptionClass : "mt-2 text-sm text-gray-500 px-1"}>
                  {block.alt}
                </figcaption>
              )}
            </figure>
          )
        }

        if (block.type === 'attribution') {
          return (
            <p key={index}>
              <em>
                {block.textBeforeLink}
                <a
                  href={block.href}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="underline underline-offset-2"
                >
                  {block.linkText}
                </a>
                {block.textAfterLink}
              </em>
            </p>
          )
        }

        return <p key={index}>{block.text}</p>
      })}
    </div>
  )
}
