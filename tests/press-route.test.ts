import { countrySummary } from '../lib/countries'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { NextRequest, NextResponse } from 'next/server'
import { isPressBotRequest } from '../lib/press-auth'

const compiled = ts.transpileModule(readFileSync('app/api/admin/press/[id]/route.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText
const id = 'aa101010-1212-4111-8111-121212121212'

test('press approval API rejects requests without bot authentication; explicit Feature reaches the service', async () => {
  const oldSecret = process.env.PRESS_BOT_SECRET
  const secret = 'fixture-only-secret-with-more-than-32-characters'
  process.env.PRESS_BOT_SECRET = secret
  try {
    const calls: unknown[][] = []
    const deps: Record<string, unknown> = {
      'next/server': { NextRequest, NextResponse },
      '@/lib/press-auth': { canReadPress: async () => false, isPressBotRequest },
      '@/lib/press-service': { publishPressRelease: async (...args: unknown[]) => {
        calls.push(args)
        return { published: true, deploy: { success: true } }
      } },
      '@/lib/press-release': {}, '@/lib/supabase-admin': { supabaseAdmin: {} },
    }
    const route = {} as typeof import('../app/api/admin/press/[id]/route')
    runInNewContext(compiled, { exports: route, require: (name: string) => {
      assert.ok(name in deps, name)
      return deps[name]
    } })
    const params = { params: Promise.resolve({ id }) }
    const url = 'http://localhost:3001/api/admin/press/' + id
    const body = JSON.stringify({ feature: true, revision: '0123456789abcdef' })
    assert.equal((await route.GET(new NextRequest(url), params)).status, 401)
    assert.equal((await route.POST(new NextRequest(url, { method: 'POST', body }), params)).status, 401)
    assert.deepEqual(calls, [])
    const result = await route.POST(new NextRequest(url, { method: 'POST', body, headers: { Authorization: 'Bearer ' + secret } }), params)
    assert.equal(result.status, 200)
    assert.deepEqual(calls, [[id, '0123456789abcdef', true]])
    const botCode = readFileSync('bot/index.ts', 'utf8')
    assert.match(botCode, /bot\.callbackQuery\(\/\^prp:/)
    assert.match(botCode, /method: "POST", headers: \{ \.\.\.pressHeaders\(\)/)
  } finally {
    if (oldSecret === undefined) delete process.env.PRESS_BOT_SECRET
    else process.env.PRESS_BOT_SECRET = oldSecret
  }
})

test('Telegram review displays source information and both publishing choices without editorial gates', async () => {
  const bot = readFileSync('bot/index.ts', 'utf8')
  const start = bot.indexOf('async function showPressReview(')
  const end = bot.indexOf('\nif (!BOT_TOKEN)', start)
  assert.ok(start >= 0 && end > start)
  const compiledReview = ts.transpileModule(bot.slice(start, end), {}).outputText
  class Keyboard {
    buttons: Array<{ text: string; callback: string }> = []
    text(text: string, callback: string) { this.buttons.push({ text, callback }); return this }
    row() { return this }
  }
  for (const embargo of [null, '2099-01-01T00:00:00Z']) {
    const messages: Array<{ text: string; buttons?: Keyboard }> = []
    const detail = {
      article: { id, title: '보도자료 기사', content: '원고', published: false, image_url: null, tags: ['country-kr', 'country-jp'], category: '뉴스', genre: 'edm', embargo_until: embargo,
        press_review: { provider: '', coverCredit: '', embargoKnown: false, rightsConfirmed: false }, content_blocks: { blocks: [{ type: 'image', credit: '' }] } },
      metadata: { assets: [], embargoHint: '금일 오후 2시 이후 보도', errors: ['fixture'] }, revision: '0123456789abcdef', blocked: null,
    }
    const sandbox = {
      LOCAL_API: 'http://localhost:3001', pressHeaders: () => ({}), fetch: async () => ({}), readApiResponse: async () => detail,
      countrySummary, InlineKeyboard: Keyboard, showPressReview: undefined as unknown as (ctx: unknown, articleId: string) => Promise<void>,
    }
    runInNewContext(compiledReview, sandbox)
    await sandbox.showPressReview({ chat: { type: 'private' }, reply: async (text: string, options?: { reply_markup: Keyboard }) => messages.push({ text, buttons: options?.reply_markup }) }, id)
    assert.match(messages[0].text, /국가 · 대한민국, 일본/)
    assert.match(messages[0].text, /원문 엠바고 · 금일 오후 2시 이후 보도/)
    assert.match(messages[0].text, /사용 권한 · 확인 기록 없음/)
    assert.match(messages[0].text, /자료 제공 · 미확인/)
    assert.match(messages[0].text, /본문 이미지 제공 · 미확인/)
    assert.ok(messages[0].text.includes(embargo ?? '엠바고 · 미확인'))
    assert.equal(messages.at(-1)?.text, '보도자료 검토')
    assert.deepEqual(messages.at(-1)?.buttons?.buttons, [
      { text: '게시', callback: `prp:${id}:0123456789abcdef:0` },
      { text: '게시 + 홈 강조 지정', callback: `prp:${id}:0123456789abcdef:1` },
      { text: '보류', callback: `prhold:${id}` }, { text: '삭제', callback: `prdel:${id}` },
    ])
  }
})
