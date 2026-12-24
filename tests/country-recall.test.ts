import test from 'node:test'
import assert from 'node:assert/strict'
import { countryTags, geographicSource } from '../lib/country-generation'

// Short source fragments from the 2026-12-23 clusters, in generation order.
// Exercise the worst case: metadata is absent even for well-grounded stories.
const cases: [string, string, string[]][] = [
  ['festival in India', '인도에서 열린 음악 축제', ['in']],
  ['built in Germany / designed and built in Argentina', '독일에서 제작된 장비와 아르헨티나에서 설계한 장비', ['ar', 'de']],
  ['ceremony in Detroit', '디트로이트의 클럽에서 열린 추모식', ['us']],
  ['Returns to Malaysia', '말레이시아에서 페스티벌을 개최한다', ['my']],
  ['Top 30 Latin Tracks', '라틴 트랙 연말 차트', []],
  ['ULTRA JAPAN 2026', 'ULTRA JAPAN 2026의 TV CM 타이업 곡', ['jp']],
  ['Tomorrowland Thailand sets\n' + geographicSource('Attention Required! | Cloudflare\nSeoul'), '태국에서 펼쳐진 공연 실황', ['th']],
  ['ブラジル発のダンスミュージック Tomorrowland Thailand', '브라질의 댄스 음악을 알리고 태국에서 첫 개최된 행사에서 신곡 공개', ['br', 'th']],
  ['オランダ南部 ベルリン', '라인업 발표. 네덜란드 남부에서 개최한다. 베를린 테크노 씬을 대표하는 DJ', ['nl']],
  ['英国 イビサ ドイツ・ケルンを拠点 オーストラリア 日本', '호주 출신 DJ와 독일 쾰른을 기반으로 활동하는 DJ. 영국 주요 라디오 방송 및 이비사(Ibiza)의 명문 클럽 DC-10에서 열리는 파티. 일본 공연을 기대한다.', ['de', 'es', 'gb']],
  ['Zoo Brazil', '주 브라질과의 믹스', []],
  ['Joliet, Illinois', '일리노이주 졸리에 위치한 공연장', ['us']],
  ['les deux frères gallois', '영국 듀오가 작업한 사운드트랙', []],
  ['C2C & P5F\n' + geographicSource('Most Popular\n1\nBerlin'), '베를린에서 열리는 행사', []],
]
for (const [i, [source, story, expected]] of cases.entries()) {
  test('December country recall ' + (i + 1), () => {
    assert.deepEqual(countryTags([], source, [], story).sort(), expected.map(c => 'country-' + c))
  })
}

test('model and grounded locations merge without accepting arbitrary translated mentions', () => {
  assert.deepEqual(countryTags([{ code: 'UK', evidence: 'イギリス' }, { code: 'AU', evidence: 'Australia' }],
    'イギリス オーストラリア 日本', ['kpop'], '호주 출신 DJ가 일본에서 공연'), ['kpop', 'country-gb', 'country-jp'])
  assert.deepEqual(countryTags(null, '東京', [], '도쿄에서 열리는 행사'), ['country-jp'])
  assert.deepEqual(countryTags([], 'Indonesia', [], '인도에서 열리는 행사'), [])
})
