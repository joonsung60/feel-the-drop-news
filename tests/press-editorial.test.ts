import test from 'node:test'
import assert from 'node:assert/strict'
import { selectPressExample } from '../lib/press-examples'
import { pressEditorialSystem, hasPressBody, normalizePressProvider, pressEditorialPrompt, pressEvidence, pressKstDate, retainAnnouncedBookingTense, retainPressClaimAttribution } from '../lib/press-editorial'

const writtenAt = new Date('2030-12-30T17:00:00Z')
const receivedAt = '2030-12-15T01:00:00Z'

function structured(raw: string) {
  const prompt = pressEditorialPrompt({ raw, provider: 'Sender', receivedAt, writtenAt }, '')
  return JSON.parse(prompt.slice(prompt.indexOf('\n') + 1, prompt.lastIndexOf('\n고유명사 매핑:')))
}

test('source credit prioritizes explicit attribution and rejects generic and reply subject badges', () => {
  assert.equal(normalizePressProvider('[메일 제목] [Blue Studio] 행사\nBlue Studio에서 제공합니다.', '"Press Officer"'), 'Blue Studio')
  assert.equal(normalizePressProvider('[메일 제목] [보도자료] 행사\n보도자료 안내', '"Blue Studio [Info]" <x@example.test>'), 'Blue Studio')
  assert.equal(normalizePressProvider('[메일 제목] Re: [Outlet] 행사\nOutlet 안녕하세요\n자료 제공: Artist Office', 'Blue Studio'), 'Artist Office')
})

test('formal release takes priority and forwarded-only copy survives while reply chains and signoffs are excluded', () => {
  const clean = pressEvidence('안녕하세요.\n아래 보도자료 전달드립니다.\n----- Forwarded message -----\nFrom: sender@example.test\n> 2031년 3월 13일 공연\n> 안내 페이지 https://example.test/secret\n편집자 드림\n주소 및 서명\n[[자료] release.docx]\n문서 원문\n■ 프레스 담당: private@example.test')
  assert.match(clean.releaseText, /문서 원문/)
  assert.match(clean.emailText, /3월 13일 공연/)
  assert.doesNotMatch(JSON.stringify(clean), /example\.test|편집자 드림|주소 및 서명/)
  assert.doesNotMatch(pressEvidence('행사 개최일은 3월 13일입니다.\nOn Wed someone wrote:\n> 예전 행사').emailText, /예전 행사/)
})

test('KST, date range inheritance and credit identities are outside model inference', () => {
  assert.equal(pressKstDate(writtenAt), '2030-12-31')
  assert.equal(pressKstDate('2030-02-30'), null)
  const result = structured(
    '2031년 3월 13일과 14일 오후 6시 공연\n2031년 5월 21일부터 5월 23일까지 축제\n12월 17일 오후 5시 예매가 시작된다.\n' +
    '「Third Day」 (Artist A, Artist B / Blue Label,\n  2030년 12월 2일 발매)')
  assert.equal(result.writtenKst, '2030-12-31')
  assert.equal(result.receivedKst, '2030-12-15')
  assert.equal(result.sourceDate, null)
  for (const date of ['2031-03-13', '2031-03-14', '2031-05-21', '2031-05-23']) {
    assert.equal(result.dateNotes.find((note: { dateKst: string }) => note.dateKst === date)?.comparedWithWriting, 'future-date')
  }
  assert.equal(result.dateNotes.find((note: { dateKst: string }) => note.dateKst === '2030-12-17')?.priorBookingAnnouncement, true)
  assert.deepEqual(result.releaseCredits, [{ work: 'Third Day', artists: ['Artist A', 'Artist B'], label: 'Blue Label', dateEvidence: '2030년 12월 2일 발매' }])
})

test('only past scheduled booking text is retimed without inventing completion or touching future events', () => {
  const source = '오는 12월 17일 오후 5시 예매가 시작된다.\n2031년 3월 13일 공연이 열린다.'
  const draft = '예매는 2030년 12월 17일 오후 5시부터 시작된다. 공연은 2031년 3월 13일 개최한다.'
  assert.equal(retainAnnouncedBookingTense(draft, source, writtenAt, receivedAt),
    '예매는 2030년 12월 17일 오후 5시부터 시작되는 것으로 안내됐다. 공연은 2031년 3월 13일 개최한다.')
  assert.equal(retainAnnouncedBookingTense(draft, '2030년 12월 17일 예매가 시작됐다.', writtenAt, receivedAt), draft)
})

test('only source-supported priority claims take the named provider before the claim', () => {
  const raw = 'Blue(블루)가 소개합니다. 최대 규모이고 본무대 최초 출연입니다.'
  assert.equal(retainPressClaimAttribution('최대 규모이며, 블루에 따르면 본무대 최초 출연이다.', raw, 'Blue'),
    '블루에 따르면, 최대 규모이며, 본무대 최초 출연이다.')
  assert.equal(retainPressClaimAttribution('최대 규모이며 본무대 최초 출연이다. 공연은 서울에서 열린다.', raw, 'Blue'),
    '블루에 따르면, 최대 규모이며 본무대 최초 출연이다. 공연은 서울에서 열린다.')
  assert.equal(retainPressClaimAttribution('협회에 따르면 최대 규모다.', raw, 'Blue'), '협회에 따르면 최대 규모다.')
  assert.equal(retainPressClaimAttribution('최대 규모다.', '공연 안내', 'Blue'), '최대 규모다.')
})

test('selects booking, festival, concert and release using only supplied material; ambiguous copy gets no example', () => {
  assert.equal(selectPressExample('이번 페스티벌 Stage Takeover에 출연한다. 지난주 앨범 발매'), 'P1')
  assert.equal(selectPressExample('팟캐스트 공개 음악회 티켓 예매 공지'), 'P2')
  assert.equal(selectPressExample('거리 축제 2차 출연진 공개. 12명이 무대에 출연한다.'), 'P3')
  assert.equal(selectPressExample('첫 싱글 발표, 첨부 파일 참고'), 'P4')
  assert.equal(selectPressExample('소식을 보내드립니다.'), null)
  assert.doesNotMatch(pressEditorialSystem('관련 소식 전달드립니다.'), /<가상_예시>/)
  assert.doesNotMatch(pressEditorialSystem('관련 소식 전달드립니다.\nOn Monday someone wrote:\n> 콘서트'), /<가상_예시>/)
  for (const source of ['Stage takeover', '콘서트', '페스티벌', 'EP']) {
    const system = pressEditorialSystem(source)
    assert.match(system, /<가상_예시>/)
    assert.match(system, /가상 예시는 끝났다/)
    assert.doesNotMatch(system, /자료 제공 ·/)
  }
})

test('attributed claim does not get a second speaker and a malformed live appearance is rewritten', () => {
  const raw = '이 행사에서 공연을 서는 최초 사례'
  assert.equal(retainPressClaimAttribution('공연사는 이 무대에 공연을 서게 되는 최초 사례라고 밝혔다.', raw, '보도처'),
    '공연사는 이 무대에 출연하는 최초 사례라고 밝혔다.')
  assert.equal(retainPressClaimAttribution('공연을 서는 사람이다.', raw, '보도처'), '출연하는 사람이다.')
})

test('short release requires a closing sentence and short evidence', () => {
  const content = '작곡가 한음이 2030년 8월 14일 새 싱글 「고요함」을 발매했다.'
  assert.ok(hasPressBody('싱글 발매', content))
  assert.equal(hasPressBody('자료 '.repeat(300), content), false)
  assert.equal(hasPressBody('싱글 발매', content.slice(0, -2)), false)
  assert.equal(hasPressBody('싱글 발매', '발매했다.'), false)
  assert.equal(hasPressBody('', content), false)
})

test('handles abbreviated current-year dates in past announcements without crossing years or changing already attributed text', () => {
  const raw = '2030년 12월 18일 오후 6시 예매를 시작한다고 안내했다.'
  const text = '예매는 12월 18일 오후 6시 시작된다.'
  assert.equal(retainAnnouncedBookingTense(text, raw, writtenAt), '예매는 12월 18일 오후 6시 시작되는 것으로 안내됐다.')
  const different = '예매는 2031년 12월 18일 오후 6시 시작된다.'
  assert.equal(retainAnnouncedBookingTense(different, raw, writtenAt), different)
  assert.equal(retainAnnouncedBookingTense(text, raw + '\n2031년 12월 18일 예매 일정', writtenAt), text)
  assert.equal(retainAnnouncedBookingTense(raw, raw, writtenAt), raw)
})
