import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanArticleText } from '../lib/article-extraction'
import { countryEvidenceForStory, recoverArticleBody } from '../lib/jobs/editorial-evidence'
import { validateArticleGrounding, getSourceDisplayNames } from '../lib/article-grounding'
import dict from '../lib/edm-entities-v2.json'
import policy from '../lib/entity-surface-policy.json'

const check = (sourceEvidence: string, title: string) =>
  validateArticleGrounding({ sourceEvidence, title, content: '', entities: dict.entities, policy }).issues.map(i => i.code)

test('720 surname cannot introduce an unrelated stage name', () => {
  assert(!getSourceDisplayNames('Cevin Fisher', dict.entities, policy).some(x => x.en === 'FISHER'))
  assert(check('Cevin Fisher', '피셔(FISHER)').includes('UNSUPPORTED_ENTITY'))
  assert(!check('Cevin Fisher and FISHER', '피셔(FISHER)').includes('UNSUPPORTED_ENTITY'))
})
test('412 lineup credit does not confer organizer role', () => {
  const source = 'Zeddが主催するフェス「Zedd In The Park」\nArmin van Buuren'
  const claim = '가 주최하는 페스티벌 ‘Zedd In The Park’'
  assert(check(source, '아민 반 뷰렌(Armin van Buuren)' + claim).includes('CONTRADICTED_ROLE') ||
    check(source, 'Armin van Buuren' + claim).includes('CONTRADICTED_ROLE'))
  assert(!check(source, '제드' + claim).includes('CONTRADICTED_ROLE'))
})
test('676 distinguish visit to Japan from Korean tour', () => {
  for (const word of ['来日', '訪日']) {
    assert(check(word, '내한 공연').includes('LOCAL_PERSPECTIVE'))
    assert(!check(word, '일본 공연을 안내한다').includes('LOCAL_PERSPECTIVE'))
    assert(!check(word + ' 韓国', '내한 공연').includes('LOCAL_PERSPECTIVE'))
  }
})
test('727 unrelated interview is not country evidence', () => {
  const article = { title: "솔라르도, 'Deeper Love' EP 발매 앞두고 EG Podcast 참여", content: '' }
  const main = { title: 'Solardo revisit their house music roots for EG Podcast', content: 'Deeper Love' }
  const extra = { title: 'Another perspective', content: 'Deeper Love' }
  const unrelated = { title: 'THEMOSTGREE: I make what I feel', content: 'Toronto-based DJ' }
  assert.deepEqual(countryEvidenceForStory([main, extra, unrelated], article, []), [main, extra])
  assert.deepEqual(countryEvidenceForStory([extra, unrelated], article, []), [extra, unrelated])
})
test('cut recommendation list, preserve inline and early headings', () => {
  const body = 'Their new release features original tracks. '.repeat(9)
  assert.equal(cleanArticleText(body + '\nRelated News\nOther artist'), cleanArticleText(body))
  assert(cleanArticleText('Intro\nNEW RELEASE\n' + body).includes('original tracks'))
})

test('189 album attribution with two supported names', () => {
  const source = 'Amelie Lens to release debut album ‘AURA’ this autumn on EXHALE\nPeggy Gou'
  const claim = '는 9월 4일 자신의 레이블 EXHALE를 통해 데뷔 앨범 ‘AURA’를 발표할 예정이다.'
  assert(check(source, '페기 구(Peggy Gou)' + claim).includes('CONTRADICTED_ROLE'))
  assert(!check(source, '아멜리 렌즈(Amelie Lens)' + claim).includes('CONTRADICTED_ROLE'))
})

test('126 and 604 retry cached gateway and challenge once without replacing a real article', async () => {
  let calls = 0
  const read = async () => { calls++; return 'original' }
  assert.equal(await recoverArticleBody('A story about Gateway time-out', read), 'A story about Gateway time-out')
  assert.equal(calls, 0)
  assert.equal(await recoverArticleBody('Gateway time-out', read), 'original')
  assert.equal(calls, 1)
  assert.equal(await recoverArticleBody('Attention Required! | Cloudflare', async () => 'Just a moment...'), '')
})

test('retain caption-only evidence and the following paragraphs', () => {
  const source = 'Concert report. '.repeat(20) + '\nPhoto data-image-caption="Tokyo"\nAn encore followed.'
  assert(cleanArticleText(source).includes('Tokyo'))
  assert(cleanArticleText(source).includes('An encore followed'))
})
test('73 Sascha Ring does not license or require DJ Sasha', () => {
  const source = 'Sascha Ring ( Apparat )'
  assert(!check(source, '사샤 링(Sascha Ring)').includes('UNSUPPORTED_ENTITY'))
  assert(check(source, '사샤 링(Sascha Ring)과 사샤(Sasha)').includes('UNSUPPORTED_ENTITY'))
})
