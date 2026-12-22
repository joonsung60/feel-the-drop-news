import assert from 'node:assert/strict'
import test from 'node:test'
import { articleMetadataTitle, episodeTitle } from '@/lib/feature-title'

test('legacy and individual episode titles have the same headline and search title', () => {
  const name = '2026년에 돌아보는 2016년'
  const headline = '페스티벌 버블의 정점과 균열'
  const old = `[특집] ${name} (1) - ${headline}`
  for (const title of [old, headline]) {
    assert.equal(episodeTitle(title, name, 1), headline)
    assert.equal(articleMetadataTitle(title, name, 1), old)
  }
  assert.equal(episodeTitle(old, name, 2), old)
  assert.equal(episodeTitle(old, null, null), old)
  assert.equal(articleMetadataTitle(headline, null, null), headline)
})
