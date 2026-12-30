import test from 'node:test'
import assert from 'node:assert/strict'
import { articleNameRules as rules } from '../lib/article-names'
import base from '../lib/edm-entities-v2.json'
import names from '../lib/article-names.json'

test('writing data preserves all established names without scoring fields', () => {
  for (const x of base.entities) {
    const row = names[x.id as keyof typeof names]
    if (x.ko_status === 'established') assert.equal(row.ko, x.ko)
    assert.ok(!('weight' in row || 'tier' in row))
  }
})
test('only attested source matches, not guessed readings', () => {
  const hints = rules('高雄 亞灣遊艇碼頭 貝隆餐酒館 渋谷 Solomun Green Velvet')
  for (const target of ['가오슝','Horizon City Marina','일반명','시부야','솔로문','그린 벨벳']) assert.ok(hints.includes(target),target)
  assert.doesNotMatch(hints,/티에스토|Belon/)
  assert.doesNotMatch(rules('Meaghan Dom Brown output advanced field day SolomunX'),/→/)
})
test('specific festival takes precedence only in overlapping spans', () => {
  const result = rules('Tomorrowland Winter and Tomorrowland. Beyond Wonderland Midwest')
  assert.match(result,/Winter → 투모로우랜드 윈터/)
  assert.match(result,/Tomorrowland → 투모로우랜드/)
  assert.doesNotMatch(rules('Tomorrowland Winter'),/Tomorrowland →/)
  assert.doesNotMatch(result,/EDC|Alison/)
})
