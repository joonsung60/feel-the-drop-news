import { selectPressExample, pressExampleSystem } from './press-examples'

const documentMarker = /^\[.+\.(?:pdf|docx)\]$/i
const forwardHeader = /^(?:-{2,}\s*)?(?:forwarded message|original message|전달된 메시지|원본 메시지)\s*[-:]*$/i
const replyHeader = /^(?:On .+ wrote:|\d{4}년.*작성:)/i
const courtesySignoff = /^(?:감사합니다[.!]?\s*)?[^.!?]{1,65}\s*(?:드림|올림)\.?$|^(?:best regards|kind regards|sincerely)[,!]?$/i
const privateContactLine = /^\s*(?:[■※]\s*)?(?:프레스\s*담당|보도\s*문의|미디어\s*문의|press contact|media contact|homepage|e-?mail|mobile|tel|fax)\s*[:：]/i

function providerName(value: string): string {
  const name = value.replace(/<[^>]+>/g, '').trim()
    .replace(/^["'“”]+|["'“”]+$/g, '').trim()
    .replace(/\s*[[(](?:info|press|pr|official|홍보|보도자료|공식)[\])]/gi, '').trim()
  const generic = /^(?:보도\s*자료|홍보\s*자료|자료|뉴스|공지|행사\s*안내|프레스\s*(?:릴리스|릴리즈|킷)|press(?:\s+release|\s+kit)?|media release|news(?: release)?|release|info|announcement|pr)$/i
  return name.length > 1 && name.length <= 120 && !generic.test(name) && !/[@<>\r\n]|https?:\/\//i.test(name) ? name : ''
}

export function normalizePressProvider(raw: string, fallback: string): string {
  const current = raw.split(/\r?\n/).filter(line => !/^\s*>/.test(line))
  const explicit = current.map(line => line.match(/^(?:자료\s*제공(?:처)?|보도자료\s*제공(?:처)?|press (?:release )?provided by|provided by)\s*[:：]\s*(.+)$/i)?.[1] ?? '')
    .map(providerName).find(Boolean)
  if (explicit) return explicit
  // A leading sender badge on the original subject is useful only if the materials also name that sender.
  const badge = current.find(line => line.startsWith('[메일 제목] '))?.match(/^\[메일 제목\] \[([^\]]{2,60})\]/)?.[1] ?? ''
  const sender = providerName(badge)
  if (sender && current.slice(1).some(line => line.toLowerCase().includes(sender.toLowerCase()))) return sender
  return providerName(fallback)
}

export function pressEvidence(raw: string) {
  const email: string[] = []
  const forwarded: string[] = []
  const documents: string[] = []
  let inDocument = false
  let inForward = false
  let afterSignature = false
  for (const original of raw.split(/\r?\n/)) {
    const trimmed = original.trim()
    const line = inForward ? trimmed.replace(/^(?:>\s*)+/, '') : trimmed
    if (documentMarker.test(line)) { inDocument = true; documents.push(line); continue }
    if (!inDocument && forwardHeader.test(line)) { inForward = true; afterSignature = false; continue }
    if (!inDocument && (replyHeader.test(line) || courtesySignoff.test(line))) afterSignature = true
    if ((!inDocument && afterSignature) || /^>/.test(line) || privateContactLine.test(line)) continue
    if (inForward && /^(?:from|date|sent|to|subject|cc|보낸\s*사람|받는\s*사람|보낸\s*날짜|제목|참조)\s*[:：]/i.test(line)) continue
    if (/^[■※]?\s*(?:이미지 소스 등 관련 자료|포스터 고화질 및 보도자료)/i.test(line)) continue
    const cleaned = line.replace(/<?https?:\/\/[^\s<>]+>?/gi, '')
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '').trim()
    if (line && !cleaned) continue
    const part = inDocument ? documents : inForward ? forwarded : email
    const prior = part.at(-1)
    if (!inDocument && /^\s{2,}\S/.test(original) && cleaned && prior && !/^[-*•]/.test(cleaned) && !/[.!?]$/.test(prior)) {
      part[part.length - 1] = prior + ' ' + cleaned
    } else part.push(cleaned)
  }
  function joinMaterial(lines: string[]) {
    return lines.join('\n').trim().replace(/\([^()]{1,240}\)/g, part => part.replace(/\n\s*/g, ' '))
  }
  const usefulEmail = email.some(line => line && !/^\[메일 제목\]|안녕하세요|아래.*(?:전달|공유|참고)|(?:자료|메일).*(?:전달|공유)(?:드립|합)니다|감사합니다/i.test(line))
  return { releaseText: joinMaterial(documents), emailText: joinMaterial(!usefulEmail && forwarded.length ? forwarded : email) }
}

export function pressKstDate(value: string | Date | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const day = new Date(value + 'T00:00:00.000Z')
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value ? value : null
  }
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
    : null
}

function releaseCredits(text: string) {
  return Array.from(text.matchAll(/[「『‘“"]([^」』’”"\n]{1,120})[」』’”"]\s*\(([^(/\n]{1,150})\s*\/\s*([^,\n)]{1,100}),\s*([^()\n]{1,100}발매)\)/g),
    ([, work, performers, label, dateEvidence]) => ({
      work, artists: performers.split(',').map(name => name.trim()).filter(Boolean),
      label: label.trim(), dateEvidence: dateEvidence.trim(),
    })).slice(0, 12)
}

function dateNotes(text: string, writtenKst: string | null, anchor: string | null) {
  const evidence = new Map<string, { dateKst: string; comparedWithWriting: string; source: string; priorBookingAnnouncement: boolean }>()
  const datePattern = /(?:(\d{4})년\s*)?(?:(\d{1,2})월\s*)?(\d{1,2})일/g
  for (const line of text.split('\n')) {
    if (/^\[메일 제목\]|엠바고|복 많이|지난해.*\d{4}년/.test(line)) continue
    let previous: { end: number; year: number; month: string } | undefined
    for (const match of line.matchAll(datePattern)) {
      const [, year, monthText, day] = match
      const gap = previous ? line.slice(previous.end, match.index) : ''
      const sharedRange = previous && /^\s*(?:[~–—,-]|부터|과|와|및|에서)\s*$/.test(gap) ? previous : null
      const month = monthText ?? sharedRange?.month
      if (!month) continue
      const initialYear = Number(year ?? sharedRange?.year ?? anchor?.slice(0, 4))
      if (!initialYear) continue
      const before = line.slice(Math.max(0, match.index - 12), match.index)
      const nextYear = !year && /내년\s*$/.test(before)
      const inferredYear = initialYear + (nextYear || (!year && sharedRange?.month === '12' && month === '1') ? 1 : 0)
      const dayString = (y: number) => `${y}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
      const date = pressKstDate(dayString(inferredYear))
      if (!date || (!year && !nextYear && !sharedRange && anchor && Math.abs(Date.parse(date) - Date.parse(anchor)) > 120 * 86_400_000)) continue
      previous = { end: match.index + match[0].length, year: inferredYear, month }
      const comparedWithWriting = !writtenKst ? 'unknown' : date < writtenKst ? 'past-date' : date > writtenKst ? 'future-date' : 'same-day'
      const quote = line.slice(Math.max(0, match.index - 42), match.index + match[0].length + 70).trim()
      const context = quote.replace(/\s+/g, ' ')
      const priorBookingAnnouncement = comparedWithWriting === 'past-date' &&
        /예매|접수|판매|신청/.test(context) && /예정|오는|시작된다|오픈한다|개시한다|(?:시작|개시|오픈)한다고\s*(?:안내|공지|발표|밝)/.test(context) &&
        !/시작됐|시작했|개시됐|개시했|오픈했|매진됐/.test(context)
      const earlier = evidence.get(date)
      if (!earlier || (!/예매/.test(earlier.source) && /예매/.test(context))) {
        evidence.set(date, { dateKst: date, comparedWithWriting, source: context, priorBookingAnnouncement })
      }
    }
  }
  return [...evidence.values()].slice(0, 16)
}

export function retainAnnouncedBookingTense(content: string, raw: string, writtenAt: Date, receivedAt?: string | null, sourceDate?: string | null) {
  const { releaseText, emailText } = pressEvidence(raw)
  const dates = dateNotes(releaseText + '\n' + emailText, pressKstDate(writtenAt), pressKstDate(sourceDate) ?? pressKstDate(receivedAt))
  for (const { dateKst, priorBookingAnnouncement } of dates) {
    if (!priorBookingAnnouncement) continue
    const [year, month, day] = dateKst.split('-').map(Number)
    // A missing year is usable only for an unambiguous date in the current calendar year.
    const omitYear = pressKstDate(writtenAt)?.startsWith(String(year)) &&
      dates.filter(item => item.dateKst.slice(4) === dateKst.slice(4)).length === 1
    const date = omitYear ? `(?:${year}년\\s*|(?<![년\\d]\\s?))${month}월\\s*${day}일` : `${year}년\\s*${month}월\\s*${day}일`
    const sentence = new RegExp(`((?:예매|접수|판매|신청)(?:는|가) [^.\\n]{0,38}?${date}[^.\\n]{0,72}?)(?:시작|개시)\\s*(?:된다|할 예정이다|될 예정이다|한다)(?=[.。]|$)`, 'g')
    content = content.replace(sentence, '$1시작되는 것으로 안내됐다')
  }
  return content
}

const superlatives = /최초|최대|가장\s*큰/

function pressProviderDisplay(raw: string, provider: string): string {
  if (!/^[\w .&-]+$/.test(provider)) return provider
  const escaped = provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return raw.match(new RegExp(`\\b${escaped}\\s*\\(([가-힣][가-힣 ]{1,38})\\)`, 'i'))?.[1] ?? provider
}

export function retainPressClaimAttribution(content: string, raw: string, provider: string) {
  const { releaseText, emailText } = pressEvidence(raw)
  const source = releaseText + '\n' + emailText
  content = content.replace(/공연을\s+서(?:게\s+되)?는(?=\s|[.,])/g, '출연하는')
  if (!provider || !superlatives.test(source)) return content
  const display = pressProviderDisplay(source, provider)
  const quoted = [...new Set([display, provider])].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const namedAttribution = new RegExp(`(?:자료를 제공한\\s+)?(?:${quoted})(?:\\s*측)?에 따르면[,，]?\\s*`, 'i')
  return content.split(/(?<=[.!?。])(?=\s)|(?=\n\n)/).map(part => {
    if (!superlatives.test(part) || /(?:라고|다고|라며|고)\s*(?:밝혔|전했|설명했|덧붙였|소개했)/.test(part)) return part
    const ownAttribution = part.match(namedAttribution)
    if (!ownAttribution && /에 따르면|측은 .*밝혔다|라고 설명했다/.test(part)) return part
    return part.replace(namedAttribution, '').replace(/\S/, char => `${display}에 따르면, ${char}`)
  }).join('')
}

export function pressEditorialSystem(raw: string) {
  const { releaseText, emailText } = pressEvidence(raw)
  return pressExampleSystem(selectPressExample([releaseText, emailText].filter(Boolean).join('\n')))
}

const checklist = `[마감 전 편집 기준]
제목은 간결한 국문명, 본문 첫 등장에 한글명(공식 원어명). 첨부 머리말과 행사 개요에서 일치하는 정식 행사 표기를 그대로 쓰고 발표사의 역할을 밝힌다. 국내 첫선이라면 그 대상을 구체화한다. 출연자는 ‘무대에 오른다’, 최초 출연은 ‘출연하는 것은 이번이 처음이다’로 쓴다. 이미 지난 예매 예정과 추후 공개는 당시 자료가 안내한 계획으로만 서술한다. 무관한 홍보·기념품은 생략한다. 곡별 참여자, 레이블, 날짜를 대조하고 짧은 자료는 짧게 마친다.`

export function pressEditorialPrompt(
  input: { raw: string; provider: string; receivedAt?: string | null; sourceDate?: string | null; writtenAt?: Date },
  nameRules: string,
) {
  const { releaseText, emailText } = pressEvidence(input.raw)
  const writtenKst = pressKstDate(input.writtenAt ?? new Date())
  const receivedKst = pressKstDate(input.receivedAt)
  const sourceDate = pressKstDate(input.sourceDate)
  const materials = [releaseText, emailText].join('\n')
  const provider = normalizePressProvider(input.raw, input.provider) || null
  const dates = dateNotes(materials, writtenKst, sourceDate ?? receivedKst)
  const material = [releaseText, emailText].filter(Boolean).join('\n')
  const selected = selectPressExample(material)
  const remarks: string[] = []
  let email = emailText || null
  const pressRelease = releaseText.replace(/\n{3,}/g, '\n\n') || null
  if (pressRelease) {
    const normalized = pressRelease.replace(/\s/g, '')
    email = emailText.split('\n').map(line => line.trim())
      .filter(line => line && !normalized.includes(line.replace(/\s/g, ''))).join('\n') || null
    const heading = pressRelease.split('\n').filter(line => line && !documentMarker.test(line)).slice(0, 3).join(' ')
    remarks.push('명칭과 발표 주체는 아래 첨부 머리말을 우선한다. 발표사가 명시되면 ‘…는 …에서 열린다고 밝혔다’로 쓴다. 발표사를 주최·제작사로 추정하지 않는다.\n' + JSON.stringify(heading))
  }
  for (const note of dates) {
    if (note.comparedWithWriting === 'past-date' && note.priorBookingAnnouncement) {
      remarks.push(note.dateKst + '은 이미 지난 예매 예정일이다. ' + JSON.stringify(provider || '자료') + ' 자료의 당초 예매 예정일과 시각, 예매처를 명사형으로 명시한다. “예매 예정일은 …로 공지됐다.” 실제 판매가 시작됐는지는 알 수 없다.')
    }
  }
  if (/추후/.test(materials)) remarks.push('추후 공개는 당시 발표 내용이다. “별도로 공개하겠다고 밝혔다”로 마치거나 생략한다.')
  if (selected === 'P2' || selected === 'P3') {
    remarks.push('수신일을 배포일로 쓰지 않는다. 제목에 연도를 반복하지 않는다. 문서에 없는 영문명을 만들지 않는다. 약칭 대신 개요의 정식 이름을 그대로 쓴다. 매회 공연일과 시각을 모두 적는다. 국내 최초에 해당하는 범위와 그 사실을 밝힌 주체를 같은 문장에 넣는다.')
    if (selected === 'P3') remarks.push('이번 회차의 새 소식과 일시·장소만 남긴다. 과거 관객 수·기록·출연진, 홍보 수식, 현재 미정이라는 문구는 모두 생략한다.')
  }
  const roles = Array.from(material.matchAll(/(?:공연\s*|작품\s*)?(?:제작|주최|주관|기획|배급|유통)(?:사)?[은는]\s+[^.\n,]{1,36}다\./g), match => match[0])
  if (roles.length) remarks.push('다음 역할 문장은 따옴표 안의 원문 어순과 종결형을 그대로 유지한다. 마지막 ‘다’는 종결어미이며 회사명이 아니다. 주어와 서술어를 바꾸지 않는다.\n' + JSON.stringify(roles))
  if (selected === 'P4' && material.length < 320) remarks.push('사실이 하나인 짧은 메일은 한 문장만 쓴다. 발매 주체와 방식을 그 한 문장 안에 담는다.')
  if (selected === 'P3' && !pressRelease) {
    if (/추후|별도/.test(material)) remarks.push('이번 공지에서 일정과 장소만 확정되었다면 행사명, 날짜, 장소를 한 문장으로 전하고 끝낸다. 출연진과 예매가 미확정인 경우 이 두 항목은 기사에서 제외한다.')
    if (/(?:추가|신규|[2-9]차)\s*(?:발표|공개|출연진|라인업)/.test(material)) remarks.push('추가 발표 기사에는 이번에 추가된 아티스트와 각각의 무대 형식만 쓴다. 종전 발표 명단은 생략한다. 전체 인원이나 팀 수를 계산하지 않는다.')
  }
  return '다음 JSON의 날짜 문맥과 자료만 사용하세요. 이름 매핑은 원문의 작품명·레이블·공식 행사 표기를 바꾸지 않는 범위에서 적용하세요.\n' +
    JSON.stringify({
      writtenKst, receivedKst, sourceDate, provider, dateNotes: dates,
      releaseCredits: releaseCredits(materials), pressRelease, email,
    }, null, 2) + '\n고유명사 매핑:\n' + nameRules + '\n\n' + checklist + '\n' + remarks.join('\n')
}

// A short email should not be padded with fabricated context just to reach 80 characters.
export function hasPressBody(raw: string, content: string) {
  const body = content.trim()
  if (body.length >= 80) return true
  if (body.length < 30 || !/[가-힣]다[.。]$/.test(body)) return false
  const { releaseText, emailText } = pressEvidence(raw)
  const evidence = (releaseText + '\n' + emailText).trim()
  return evidence.length > 0 && evidence.length <= 500
}
