import { articleNameRules } from '../article-names'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'
import { COUNTRY_OUTPUT, countrySchema, countryTags, splitTranslation, parseArticleJson, removeUnsupportedLocalClaims } from '../country-generation'
import { SYSTEM_PROMPT_A, SYSTEM_PROMPT_B } from '@/lib/prompts'
import { findGenre } from '@/lib/taxonomy'
import displayNames from '@/lib/display-names.json'
import Anthropic from '@anthropic-ai/sdk'
import { importMarkdownDocument, projectBlocksToContent } from '../article-blocks'
import { layoutPressImages, pressAttribution, privateImageUrl, type PressMetadata, type PressReview } from '../press-release'
import { validateArticleGrounding } from '../article-grounding'
import entityDict from '../edm-entities-v2.json'
import entitySurfacePolicy from '../entity-surface-policy.json'
import { hasPressBody, normalizePressProvider, pressEditorialPrompt, pressEditorialSystem, retainAnnouncedBookingTense, retainPressClaimAttribution } from '../press-editorial'

const anthropic = new Anthropic({
  apiKey: process.env.CLAUDE_API,
})

function collapseLineBreaksInsideQuotes(text: string): string {
  let result = text.replace(/“([^”]*)”/g, (_, inner) => {
    const fixed = inner.replace(/\n+/g, ' ').replace(/ {2,}/g, ' ').trim()
    return `“${fixed}”`
  })
  result = result.replace(/"([^"]*)"/g, (_, inner) => {
    const fixed = inner.replace(/\n+/g, ' ').replace(/ {2,}/g, ' ').trim()
    return `"${fixed}"`
  })
  return result
}

const ARTICLE_RESPONSE_FORMAT = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    content: { type: 'string' },
    slug: { type: 'string' },
    category: { type: 'string' },
    genre: { type: 'string' },
    countries: countrySchema,
  },
  required: ['title', 'content', 'slug', 'category', 'genre', 'countries'],
}

type TextSourceMode = 'article' | 'translate'

type TextSourceRow = {
  id: string
  raw_text: string
  source_memo: string | null
  source_url: string | null
  source_date: string | null
  generated_article_id: string | null
  status: string
  mode: TextSourceMode | null
  press_metadata?: PressMetadata | null
}

type GeneratedArticle = {
  title: string
  content: string
  slug: string
  category: string
  genre: string
  countries?: unknown
  kpop?: boolean
}

const ALLOWED_CATEGORIES = ['페스티벌', '릴리즈', '뉴스']
const DEFAULT_CATEGORY = '뉴스'
const DEFAULT_GENRE = 'edm'
const SLUG_MAX_LENGTH = 50

const displayNameReplacements = Object.entries(displayNames as Record<string, string>)
  .filter(([en, ko]) => en !== ko)
  .sort((a, b) => b[0].length - a[0].length)

function applyDisplayNameMapping(text: string): string {
  let result = text
  for (const [en, ko] of displayNameReplacements) {
    result = result.replaceAll(en, ko)
  }
  return result
}

function normalizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/, '')
}

function normalizeCategory(raw: string): string {
  const trimmed = raw.trim()
  return ALLOWED_CATEGORIES.includes(trimmed) ? trimmed : DEFAULT_CATEGORY
}

function normalizeGenre(raw: string): string {
  return findGenre(raw)?.slug ?? DEFAULT_GENRE
}

function normalizeGenreForCategory(category: string, raw: string): string {
  if (category !== '릴리즈') return DEFAULT_GENRE
  return normalizeGenre(raw)
}

async function ensureUniqueSlug(base: string): Promise<string> {
  const safeBase = base || `article-${Date.now().toString(36)}`
  let candidate = safeBase
  for (let suffix = 2; suffix < 100; suffix++) {
    const { data } = await supabase
      .from('articles')
      .select('id')
      .eq('slug', candidate)
      .maybeSingle()
    if (!data) return candidate
    candidate = `${safeBase}-${suffix}`
  }
  return `${safeBase}-${Date.now().toString(36)}`
}

function extractJsonCandidates(response: string): string[] {
  const candidates: string[] = []
  const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced?.[1]) candidates.push(fenced[1].trim())

  const firstBrace = response.indexOf('{')
  const lastBrace = response.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(response.slice(firstBrace, lastBrace + 1).trim())
  }

  candidates.push(response.trim())
  return Array.from(new Set(candidates.filter(Boolean)))
}

function parseGeneratedArticle(response: string): GeneratedArticle | null {
  const candidates = extractJsonCandidates(response)

  for (const candidate of candidates) {
    try {
      const parsed = parseArticleJson(candidate) as Partial<GeneratedArticle>
      if (typeof parsed.title === 'string' && typeof parsed.content === 'string') {
        return {
          title: parsed.title.trim(),
          content: parsed.content.trim(),
          slug: typeof parsed.slug === 'string' ? parsed.slug.trim() : '',
          category: typeof parsed.category === 'string' ? parsed.category.trim() : '',
          countries: parsed.countries,
          genre: typeof parsed.genre === 'string' ? parsed.genre.trim() : '',
          kpop: parsed.kpop === true,
        }
      }
    } catch {
      // Try next
    }
  }

  const titleMatch = response.match(/(?:^|\n)\s*(?:제목|title)\s*[:：]\s*(.+)/i)
  const contentMatch = response.match(
    /(?:^|\n)\s*(?:본문|내용|content)\s*[:：]\s*([\s\S]+?)(?=\n\s*(?:슬러그|slug|카테고리|category|장르|genre)\s*[:：]|$)/i
  )

  if (titleMatch && contentMatch) {
    const slugMatch = response.match(/(?:^|\n)\s*(?:슬러그|slug)\s*[:：]\s*(.+)/i)
    const categoryMatch = response.match(/(?:^|\n)\s*(?:카테고리|category)\s*[:：]\s*(.+)/i)
    const genreMatch = response.match(/(?:^|\n)\s*(?:장르|genre)\s*[:：]\s*(.+)/i)

    return {
      title: titleMatch[1].trim(),
      content: contentMatch[1].trim(),
      slug: slugMatch?.[1].trim() ?? '',
      category: categoryMatch?.[1].trim() ?? '',
      genre: genreMatch?.[1].trim() ?? '',
    }
  }

  return null
}

function buildPrompt(source: TextSourceRow, displayNameRules: string): string {
  let sourceDateStr = '없음'
  if (source.source_date) {
    const date = new Date(`${source.source_date}T00:00:00+09:00`)
    if (!Number.isNaN(date.getTime())) {
      sourceDateStr = date.toLocaleDateString('ko-KR', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Asia/Seoul',
      })
    }
  }

  return `아래는 사용자가 제공한 텍스트 소스(유튜브 트랜스크립트, 인터뷰 원문 등)입니다.
이 텍스트와 소스 메모를 바탕으로 한국어 EDM 기사를 작성하세요.

중요:
- 텍스트 원문의 내용을 충실히 반영하되, 한국어 EDM 기사체로 자연스럽게 재구성하세요.
- 정보가 부족하면 추측하지 마세요.
- 소스 메모는 사용자의 맥락 보충 자료입니다.
- 다음의 고유명사 표기 규칙을 따르세요:
${displayNameRules}
- 출력은 반드시 JSON 객체 하나만 허용됩니다. 마크다운 코드블록, 설명 문장 등을 붙이지 마세요.
- JSON 키는 "title", "content", "slug", "category", "genre", "countries" 여섯 개입니다.
- JSON 문자열 안의 줄바꿈은 \\n으로 이스케이프하세요.
- category는 "페스티벌", "릴리즈", "뉴스" 셋 중 하나만 사용하세요.
- genre는 category가 "릴리즈"일 때만 "house", "techno", "trance", "drum-and-bass", "dubstep", "ambient" 중 하나를 사용하세요. 그 외는 "edm"으로 두세요.

[소스 메모 (맥락)]
${source.source_memo ?? '없음'}

[관련 날짜]
${sourceDateStr}

[텍스트 원문 (트랜스크립트/인터뷰 등)]
${source.raw_text}

${COUNTRY_OUTPUT}`
}

async function generateArticle(source: TextSourceRow): Promise<GeneratedArticle> {
  const displayNameRules = articleNameRules(source.raw_text ?? '')
  const ollamaUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434'
  const press = source.press_metadata
  const ollamaModel = (press ? process.env.OLLAMA_PRESS_MODEL : undefined) || process.env.OLLAMA_MODEL || 'qwen3:14b'
  const pressInput = press ? pressEditorialPrompt({
    raw: source.raw_text, provider: press.provider, receivedAt: press.receivedAt,
    sourceDate: source.source_date, writtenAt: new Date(),
  }, displayNameRules) : null
  let lastError = '생성 실패'
  let lastResponsePreview = ''

  for (let attempt = 1; attempt <= (press ? 1 : 2); attempt++) {
    const retryGuidance = attempt > 1
      ? `\n이전 응답은 검증에 실패했습니다. 실패 이유: ${lastError}\n이번에는 반드시 title, content, slug, category, genre, countries 여섯 키를 모두 채운 JSON 객체 하나만 출력하세요.\n`
      : ''

    const res = await fetch(`${ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(press ? { signal: AbortSignal.timeout(10 * 60_000) } : {}),
      body: JSON.stringify({
        model: ollamaModel,
        system: press ? pressEditorialSystem(source.raw_text) : SYSTEM_PROMPT_A,
        prompt: (pressInput ?? buildPrompt(source, displayNameRules)) + retryGuidance,
        format: press ? { ...ARTICLE_RESPONSE_FORMAT, properties: { ...ARTICLE_RESPONSE_FORMAT.properties, kpop: { type: 'boolean' } }, required: [...ARTICLE_RESPONSE_FORMAT.required, 'kpop'] } : ARTICLE_RESPONSE_FORMAT,
        options: { num_ctx: 32768, num_predict: press ? 4096 : 16384 },
        stream: false,
        think: false,
      }),
    })

    const data = await res.json().catch(() => null)

    if (!res.ok) {
      lastError = `Ollama 오류: ${JSON.stringify(data).slice(0, 300)}`
      continue
    }

    if (!data?.response || typeof data.response !== 'string') {
      lastError = `Ollama 응답 없음: ${JSON.stringify(data).slice(0, 300)}`
      continue
    }

    lastResponsePreview = data.response.slice(0, 500)

    const generated = parseGeneratedArticle(data.response)
    if (!generated) {
      lastError = 'Ollama 응답을 기사 JSON으로 파싱하지 못했습니다.'
      continue
    }
    generated.content = removeUnsupportedLocalClaims(generated.content, source.raw_text)
    if (press) {
      const combined = generated.title + generated.content
      const korean = combined.match(/[가-힣]/g)?.length ?? 0
      const latin = combined.match(/[a-z]/gi)?.length ?? 0
      if (generated.title.length < 4 || !hasPressBody(source.raw_text, generated.content) || korean / Math.max(1, korean + latin) < 0.3 ||
        /https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|press\.invalid|직접\s*(?:듣|청취|들어|분석)|들어보니|청취해\s*본/i.test(combined)) {
        lastError = '보도자료 기사 품질 또는 비공개 정보 검증 실패'
        continue
      }
      const grounding = validateArticleGrounding({
        sourceEvidence: source.raw_text,
        title: applyDisplayNameMapping(generated.title), content: applyDisplayNameMapping(generated.content),
        entities: entityDict.entities, policy: entitySurfacePolicy,
      })
      if (!grounding.ok) {
        lastError = '원문에서 확인할 수 없는 EDM 고유명사가 포함되었습니다.'
        continue
      }
    }

    return generated
  }

  if (press) throw new Error('보도자료 기사 생성 또는 검증 실패')
  throw new Error(
    `${lastError}${lastResponsePreview ? ` 응답 미리보기: ${lastResponsePreview}` : ''}`
  )
}

type GeneratedTranslation = {
  tags: string[]
  title: string
  content: string
}

function buildTranslatePrompt(source: TextSourceRow): string {
  const displayNameRules = articleNameRules(source.raw_text ?? '')
  let sourceDateStr = '없음'
  if (source.source_date) {
    const date = new Date(`${source.source_date}T00:00:00+09:00`)
    if (!Number.isNaN(date.getTime())) {
      sourceDateStr = date.toLocaleDateString('ko-KR', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Asia/Seoul',
      })
    }
  }

  return `다음 원문을 한국어로 충실히 번역하세요.

[displayNameRules]
${displayNameRules}

[소스 메모 (맥락)]
${source.source_memo ?? '없음'}

[관련 날짜]
${sourceDateStr}

[원문]
${source.raw_text}
`
}

async function generateTranslation(source: TextSourceRow): Promise<GeneratedTranslation> {
  const promptText = buildTranslatePrompt(source)

  const message = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 8192,
    system: SYSTEM_PROMPT_B,
    messages: [{ role: 'user', content: promptText }],
  })

  const firstBlock = message.content[0]
  if (!firstBlock || firstBlock.type !== 'text') {
    throw new Error('Claude API 응답이 없습니다.')
  }

  const translation = splitTranslation(firstBlock.text, source.raw_text)
  let translatedContent = translation.content
  if (!translatedContent) {
    throw new Error('Claude API 번역 내용이 비어 있습니다.')
  }

  console.log('[text-source/translate] 후처리 전 줄바꿈 패턴:',
    translatedContent.slice(0, 500).replace(/\n/g, '↵').replace(/\r/g, '↩'))

  translatedContent = collapseLineBreaksInsideQuotes(translatedContent)

  translatedContent = translatedContent
    .replace(/\n{3,}/g, '\n\n')
    .replace(/(?<!\n)\n(?!\n)/g, '\n\n')

  translatedContent = translatedContent
    .replace(/\n{2,}/g, '§PARA§')
    .replace(/\n/g, ' ')
    .replace(/§PARA§/g, '\n\n')
    .trim()

  const contentLines = translatedContent.split('\n\n')
  let generatedTitle = ''
  if (contentLines.length > 1) {
    const firstChunk = contentLines[0].trim()
    if (firstChunk.length <= 150 && !firstChunk.startsWith('“') && !firstChunk.startsWith('"')) {
      generatedTitle = firstChunk.replace(/^[#*_\s]+|[#*_\s]+$/g, '').trim()
      translatedContent = contentLines.slice(1).join('\n\n').trim()
    }
  }

  const title = generatedTitle || '제목 없음'

  return { title, content: translatedContent, tags: translation.tags }
}

export type TextSourceGenerationResult = {
  article: Record<string, unknown> | null
  press?: boolean
}

async function generatePressDraft(source: TextSourceRow, metadata: PressMetadata): Promise<TextSourceGenerationResult> {
  if (source.status === 'generated') {
    return { article: source.generated_article_id ? { id: source.generated_article_id } : null, press: true }
  }
  if (metadata.errors?.length) throw new Error('보도자료 첨부파일 처리 실패: 편집인 확인 필요')
  const generated = await generateArticle(source)
  const title = applyDisplayNameMapping(generated.title)
  const provider = normalizePressProvider(source.raw_text, metadata.provider)
  const withBookingTense = retainAnnouncedBookingTense(generated.content, source.raw_text, new Date(), metadata.receivedAt, source.source_date)
  const content = applyDisplayNameMapping(retainPressClaimAttribution(withBookingTense, source.raw_text, provider))
  const slug = await ensureUniqueSlug(normalizeSlug(generated.slug))
  const category = normalizeCategory(generated.category)
  const { cover, document } = layoutPressImages(importMarkdownDocument(content), metadata.assets)
  const review: PressReview = {
    provider, coverCredit: cover?.credit ?? '',
    embargoKnown: metadata.embargoKnown, rightsConfirmed: false,
  }
  const blocks = pressAttribution(document, review)
  const { data: id, error } = await supabase.rpc('save_press_draft', {
    source_id: source.id,
    draft: {
      title, content: projectBlocksToContent(blocks), content_blocks: blocks, slug, category,
      genre: normalizeGenreForCategory(category, generated.genre),
      tags: countryTags(generated.countries, source.raw_text, generated.kpop ? ['kpop'] : [], title + '\n' + content),
      image_url: cover ? privateImageUrl(cover) : null, cover_image_mode: cover ? 'custom' : 'none',
      show_cover_in_article: Boolean(cover), embargo_until: metadata.embargoUntil,
      press_review: review, source_message_ids: metadata.messageIds,
    },
  })
  if (error) throw new Error('보도자료 초안 저장 실패')
  return { article: id ? { id } : null, press: true }
}

export async function generateFromTextSource(
  textSourceId: string
): Promise<TextSourceGenerationResult> {
  if (!textSourceId) {
    throw new Error('textSourceId가 필요합니다.')
  }

  const { data: source, error: sourceError } = await supabase
    .from('text_sources')
    .select('*')
    .eq('id', textSourceId)
    .maybeSingle()

  if (sourceError) {
    throw new Error(sourceError.message)
  }

  if (!source) {
    throw new Error('텍스트 소스를 찾을 수 없습니다.')
  }

  const textSource = source as TextSourceRow
  if (textSource.press_metadata) return generatePressDraft(textSource, textSource.press_metadata)

  if (!textSource.raw_text?.trim()) {
    throw new Error('텍스트 원문이 없습니다.')
  }

  if (textSource.generated_article_id) {
    const { data: existingArticle, error: existingArticleError } = await supabase
      .from('articles')
      .select('id')
      .eq('id', textSource.generated_article_id)
      .maybeSingle()

    if (existingArticleError) {
      throw new Error(existingArticleError.message)
    }

    if (existingArticle) {
      throw new Error('이미 기사 초안이 생성된 텍스트 소스입니다.')
    }

    const { error: resetError } = await supabase
      .from('text_sources')
      .update({
        generated_article_id: null,
        status: 'pending',
      })
      .eq('id', textSource.id)

    if (resetError) {
      throw new Error(resetError.message)
    }

    textSource.generated_article_id = null
  }

  const mode: TextSourceMode = textSource.mode === 'translate' ? 'translate' : 'article'

  let title: string
  let content: string
  let slug: string
  let category: string
  let genre: string
  let tags: string[]

  if (mode === 'translate') {
    const translated = await generateTranslation(textSource)
    tags = translated.tags
    title = applyDisplayNameMapping(translated.title)
    content = applyDisplayNameMapping(translated.content)
    if (textSource.source_url) {
      content += `\n\n*원문 참조: ${textSource.source_url}*`
    }
    slug = await ensureUniqueSlug(normalizeSlug(title))
    category = '인터뷰'
    genre = DEFAULT_GENRE
  } else {
    const generated = await generateArticle(textSource)
    tags = countryTags(generated.countries, textSource.raw_text, [], generated.title + '\n' + generated.content)
    title = applyDisplayNameMapping(generated.title)
    content = applyDisplayNameMapping(generated.content)
    if (textSource.source_url) {
      content += `\n\n*원문 참조: ${textSource.source_url}*`
    }
    slug = await ensureUniqueSlug(normalizeSlug(generated.slug))
    category = normalizeCategory(generated.category)
    genre = normalizeGenreForCategory(category, generated.genre)
  }

  const { data: article, error: articleError } = await supabase
    .from('articles')
    .insert({
      title,
      content,
      tags,
      cluster_id: null,
      published: false,
      slug,
      category,
      genre,
    })
    .select()
    .single()

  if (articleError) {
    throw articleError
  }

  const { error: updateError } = await supabase
    .from('text_sources')
    .update({
      generated_article_id: article.id,
      status: 'generated',
    })
    .eq('id', textSource.id)

  if (updateError) {
    throw updateError
  }

  return { article }
}
