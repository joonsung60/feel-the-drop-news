import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { GET, POST } from '../app/api/cron/route'
import { CATEGORY_NAV, CATEGORY_ARCHIVES, categoryPath, matchesCategory } from '../lib/taxonomy'

test('cron fails closed without a configured bearer and forwards only authorized requests', async t => {
  const original = process.env.CRON_SECRET
  t.after(() => {
    if (original === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = original
  })
  const collect = t.mock.method(globalThis, 'fetch', async () => Response.json({ collected: 7 }))
  const url = 'http://127.0.0.1:3001/api/cron'
  for (const handler of [GET, POST]) {
    const calls = collect.mock.callCount()
    delete process.env.CRON_SECRET
    assert.equal((await handler(new NextRequest(url))).status, 503)
    process.env.CRON_SECRET = 'local-test'
    assert.equal((await handler(new NextRequest(url))).status, 401)
    assert.equal(collect.mock.callCount(), calls)
    const result = await handler(new NextRequest(url, { headers: { authorization: 'Bearer local-test' } }))
    assert.equal((await result.json()).collected, 7)
    assert.equal(collect.mock.callCount(), calls + 1)
    assert.equal(collect.mock.calls[calls].arguments[0], 'http://127.0.0.1:3001/api/collect')
  }
})

test('one feature nav link routes to the standalone series archive', () => {
  const paths = CATEGORY_NAV.map(item => categoryPath(item.slug))
  assert.equal(paths.filter(path => path === '/features/').length, 1)
  assert.ok(!CATEGORY_ARCHIVES.some(item => item.slug === 'features'))
  assert.ok(matchesCategory('특집', 'features'))
  assert.ok(matchesCategory('FEATURES', 'features'))
  assert.ok(!matchesCategory('뉴스', 'features'))
})
