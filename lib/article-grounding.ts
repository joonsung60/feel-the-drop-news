export type GroundingIssueCode =
  | 'CONTRADICTED_ROLE'
  | 'LOCAL_PERSPECTIVE'
  | 'UNSUPPORTED_ENTITY'
  | 'MISMATCHED_ENTITY_PAIR'
  | 'SOURCE_EVIDENCE_UNAVAILABLE'

export type GroundingEntity = {
  id: string
  en: string
  aliases_en: string[]
  ko: string | null
  ko_status: string
  ko_avoid: string[]
}

export type EntitySurfacePolicy = {
  entities: Record<string, {
    role?: string
    contextual_surfaces?: Record<string, {
      before?: string[]
      after?: string[]
      max_gap_chars?: number
    }>
  }>
}

export type GroundingIssue = {
  code: GroundingIssueCode
  message: string
  entity: { id: string; en: string; surface: string } | null
  sourceEvidence: string | null
}

export type GroundingResult = {
  ok: boolean
  issues: GroundingIssue[]
}

export type GroundingSource = { title: string | null; content: string | null }

export function prepareGroundingSources(sources: GroundingSource[]) {
  return sources.map((source) => ({
    title: (source.title ?? '').replace(/\s+/g, ' ').slice(0, 500).trim(),
    content: (source.content ?? '')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .slice(0, 2500)
      .trim(),
  }))
}

export function buildGroundingEvidence(sources: GroundingSource[]): string {
  return prepareGroundingSources(sources)
    .flatMap((source) => [source.title, source.content])
    .filter(Boolean)
    .join('\n\n')
}

function normalized(text: string): string {
  return text.toLocaleLowerCase('en-US')
}

function findSurfaceInText(text: string, surface: string): boolean {
  if (!surface || surface.length < 2) return false
  let from = 0
  while (true) {
    const index = text.indexOf(surface, from)
    if (index < 0) return false
    const before = index === 0 ? ' ' : text[index - 1]
    const after = index + surface.length >= text.length ? ' ' : text[index + surface.length]
    // A surname in a longer credit is not independent evidence of the artist.
    if (surface === 'fisher' && /\bcevin\s+$/.test(text.slice(0, index))) {
      from = index + surface.length
      continue
    }
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true
    from = index + 1
  }
}

function findContextualSurfaceInText(
  text: string,
  surface: string,
  beforeContexts: string[],
  afterContexts: string[],
  maxGapChars: number,
): boolean {
  const hasBoundary = (index: number, value: string) => {
    const before = index === 0 ? ' ' : text[index - 1]
    const end = index + value.length
    const after = end >= text.length ? ' ' : text[end]
    return !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)
  }
  const allowedGap = (gap: string) => gap.length <= maxGapChars
    && /^[\s,.:;()'"\[\]\-–—]*$/.test(gap.replace(/\bthe\b/g, ''))
  const contextMatches = (
    contexts: string[],
    contextBeforeSurface: boolean,
    surfaceIndex: number,
    surfaceEnd: number,
  ) => contexts.some((context) => {
    let contextIndex = text.indexOf(context)
    while (contextIndex >= 0) {
      if (hasBoundary(contextIndex, context)) {
        const contextEnd = contextIndex + context.length
        const gap = contextBeforeSurface
          ? text.slice(contextEnd, surfaceIndex)
          : text.slice(surfaceEnd, contextIndex)
        if ((contextBeforeSurface ? contextEnd <= surfaceIndex : contextIndex >= surfaceEnd) && allowedGap(gap)) {
          return true
        }
      }
      contextIndex = text.indexOf(context, contextIndex + 1)
    }
    return false
  })

  let from = 0
  while (true) {
    const index = text.indexOf(surface, from)
    if (index < 0) return false
    const end = index + surface.length
    if (hasBoundary(index, surface) && (
      contextMatches(beforeContexts, true, index, end)
      || contextMatches(afterContexts, false, index, end)
    )) return true
    from = index + 1
  }
}

function entityMatchesText(
  text: string,
  entity: GroundingEntity,
  policy: EntitySurfacePolicy,
  surfaces: string[],
): string | null {
  const haystack = normalized(text)
  const contextual = policy.entities[entity.en]?.contextual_surfaces ?? {}

  for (const originalSurface of surfaces.sort((a, b) => b.length - a.length)) {
    const surface = normalized(originalSurface)
    const contextualRule = Object.entries(contextual)
      .find(([candidate]) => normalized(candidate) === surface)?.[1]
    const matched = contextualRule
      ? findContextualSurfaceInText(
          haystack,
          surface,
          (contextualRule.before ?? []).map(normalized),
          (contextualRule.after ?? []).map(normalized),
          contextualRule.max_gap_chars ?? 12,
        )
      : findSurfaceInText(haystack, surface)
    if (matched) return originalSurface
  }
  return null
}

export function findSourceEntities(
  sourceEvidence: string,
  entities: GroundingEntity[],
  policy: EntitySurfacePolicy,
): GroundingEntity[] {
  if (!sourceEvidence.trim()) return []
  return entities.filter((entity) => entityMatchesText(
    sourceEvidence,
    entity,
    policy,
    [entity.en, ...entity.aliases_en],
  ))
}

export function getSourceDisplayNames(
  sourceEvidence: string,
  entities: GroundingEntity[],
  policy: EntitySurfacePolicy,
) {
  return findSourceEntities(sourceEvidence, entities, policy).flatMap((entity) => {
    if (entity.ko_status !== 'established' || !entity.ko?.trim()) return []
    return [{ en: entity.en, ko: entity.ko, koAvoid: entity.ko_avoid }]
  })
}

function sourceExcerpt(sourceEvidence: string, surface: string): string | null {
  const index = normalized(sourceEvidence).indexOf(normalized(surface))
  if (index < 0) return null
  return sourceEvidence.slice(Math.max(0, index - 40), Math.min(sourceEvidence.length, index + surface.length + 40))
}

export function validateArticleGrounding(input: {
  sourceEvidence: string
  title: string
  content: string
  entities: GroundingEntity[]
  policy: EntitySurfacePolicy
}): GroundingResult {
  const { sourceEvidence, title, content, entities, policy } = input
  if (!sourceEvidence.trim()) {
    return {
      ok: false,
      issues: [{
        code: 'SOURCE_EVIDENCE_UNAVAILABLE',
        message: '클러스터에 연결된 원문 제목 또는 본문 근거를 구성할 수 없습니다.',
        entity: null,
        sourceEvidence: null,
      }],
    }
  }

  const allowed = new Map(findSourceEntities(sourceEvidence, entities, policy).map((entity) => [entity.id, entity]))
  const output = `${title}\n${content}`
  const issues: GroundingIssue[] = []
  if (/来日|訪日/.test(sourceEvidence) && !/韓国|訪韓|ソウル|Korea|Seoul|서울|한국/i.test(sourceEvidence)
    && /(?:내한(?:\s*공연|을|이|한|했|하|할)|방한\s*공연)/.test(output.replace(/안내한/g, ''))) {
    issues.push({
      code: 'LOCAL_PERSPECTIVE', entity: null, sourceEvidence: null,
      message: '来日·訪日は 일본 방문입니다. 한국 공연 근거가 없으므로 원문의 도시와 국가를 명시하세요.',
    })
  }

  // Require both an explicit organizer and the same named event. Never infer
  // exclusivity from a lineup, an ambiguous pronoun or a second article.
  const hosts = [...sourceEvidence.matchAll(/(?:^|[\n。])([A-Z][A-Za-z0-9]{2,20})が主催する(?:フェス|イベント)「([^」]+)」/gm)]
  for (const [, name, event] of hosts) {
    const host = entities.find(e => e.en.toLowerCase() === name.toLowerCase())
    if (!host || hosts.some(h => h[2] === event && h[1] !== name)) continue
    const match = output.match(/(?:^|[.!?\n]\s*)([가-힣A-Za-z ]{2,35}?)(?:\([^)]+\))?[이가] 주최(?:한|하는) (?:페스티벌|행사) [‘'“"]([^’'”"]+)/m)
    if (!match || match[2] !== event) continue
    const other = entities.find(e => e.id !== host.id && (e.ko === match[1].trim() || e.en === match[1].trim()))
    if (other) issues.push({
      code: 'CONTRADICTED_ROLE', entity: null, sourceEvidence: event,
      message: event + ' 주최자가 원문(' + name + ')과 다릅니다. 출연진과 주최자를 구별하세요.',
    })
  }


  // Explicit sole debut album credit, even if both artists are in the source.
  const credits = [...sourceEvidence.matchAll(/^([A-Z][A-Za-z0-9 -]{2,34}) to release debut album [‘'“"]([^’'”"\n]{3,70})/gm)]
  for (const [, artist, work] of credits) {
    const owner = entities.find(e => e.en === artist)
    if (!owner || credits.some(c => c[2] === work && c[1] !== artist)) continue
    for (const claim of output.matchAll(/(?:^|[.!?]\s+)([가-힣A-Za-z0-9 -]{2,35}?)(?:\([^)]+\))?[은는] [^.!?\n]{0,50}?데뷔 앨범 [‘'“"]([^’'”"\n]+)[’'”"](?:을|를) (?:발표|발매|공개)/gm)) {
      if (claim[2] !== work || !entities.some(e => e.id !== owner.id && (e.ko === claim[1] || e.en === claim[1]))) continue
      issues.push({
        code: 'CONTRADICTED_ROLE', entity: null, sourceEvidence: work,
        message: work + ' 데뷔 앨범의 원문 아티스트는 ' + artist + '입니다. 발매 주체와 인용을 확인하세요.',
      })
    }
  }

  for (const entity of entities) {
    // A full source-backed name may share a Korean transcription with another DJ.
    const candidateText = entity.en.toLowerCase() === 'sasha' && /\bSascha Ring\b/i.test(sourceEvidence)
      ? output.replace(/사샤\s+링(?:\s*\(Sascha Ring\))?/gi, ' ')
      : output
    const surface = entityMatchesText(
      candidateText,
      entity,
      policy,
      [entity.en, ...entity.aliases_en, ...(entity.ko ? [entity.ko] : []), ...entity.ko_avoid],
    )
    if (surface && !allowed.has(entity.id)) {
      issues.push({
        code: 'UNSUPPORTED_ENTITY',
        message: `${entity.en}/${surface}는 원문 근거에서 발견되지 않았습니다.`,
        entity: { id: entity.id, en: entity.en, surface },
        sourceEvidence: null,
      })
    }
  }

  for (const entity of entities) {
    const koreanSurfaces = [entity.ko, ...entity.ko_avoid]
      .filter((surface): surface is string => Boolean(surface))
      .sort((a, b) => b.length - a.length)
    for (const koreanSurface of koreanSurfaces) {
      const pattern = new RegExp(`${koreanSurface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(([^)]+)\\)`, 'g')
      for (const match of output.matchAll(pattern)) {
        const latinSurface = match[1].trim()
        if (!/\p{Script=Latin}/u.test(latinSurface)) continue
        const validLatinSurfaces = [entity.en, ...entity.aliases_en]
        if (!validLatinSurfaces.some((surface) => normalized(surface) === normalized(latinSurface))) {
          issues.push({
            code: 'MISMATCHED_ENTITY_PAIR',
            message: `${koreanSurface}와 괄호 속 ${latinSurface}는 같은 엔티티 표기가 아닙니다.`,
            entity: { id: entity.id, en: entity.en, surface: match[0] },
            sourceEvidence: sourceExcerpt(sourceEvidence, latinSurface),
          })
        }
      }
    }
  }

  return { ok: issues.length === 0, issues }
}
