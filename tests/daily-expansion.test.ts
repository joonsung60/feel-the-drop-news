import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Execute the CLI with no access to the live DB, model, filesystem, or Telegram.
const cli = ts.transpileModule(readFileSync('scripts/expansion-deliver.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function fixture() {
  const day = '/isolated/2026-12-31-delivery.json'
  const files = new Map([['/isolated/selected.json', JSON.stringify(
    Array.from({ length: 12 }, (_, i) => ({ url: 'https://example.test/' + i, title: String(i) })),
  )]])
  let ids = 0
  const messages: string[] = []
  const generated: string[] = []
  const ledger = () => JSON.parse(files.get(day) ?? '[]') as { id: string; delivery?: string }[]
  class Clock extends Date {
    constructor(time = Clock.now()) { super(time) }
    static now() { return Date.parse('2026-12-30T16:20:00Z') }
    getHours() { return 1 }
    getMinutes() { return 20 }
  }
  async function run({ busy = false, published = false, uncertain = false } = {}) {
    const process = { argv: ['node', 'cli', '/isolated', '--deliver'], exitCode: 0,
      env: { BOT_TOKEN: 'fixture', ALLOWED_USERS: '1' } }
    const dependencies: Record<string, unknown> = {
      'node:fs': {
        readFileSync: (path: string) => files.get(path),
        writeFileSync: (path: string, data: string) => files.set(path, data),
        existsSync: (path: string) => files.has(path),
        renameSync: (src: string, dst: string) => files.set(dst, files.get(src)!),
      },
      'node:crypto': { randomUUID: () => String(++ids) },
      'node:child_process': { execFileSync: (cmd: string) => cmd === 'systemctl' ? 'inactive' : '' },
      '../lib/supabase-admin': { supabaseAdmin: { from(table: string) {
        assert.ok(['job_queue', 'daily_pipeline_runs', 'raw_articles', 'suggested_clusters', 'articles'].includes(table))
        let id = ''
        return {
          select() { return this },
          eq(key: string, value: string | boolean) {
            if (key === 'id') id = String(value)
            if (key === 'published') assert.equal(value, false)
            return this
          },
          in() { return table === 'job_queue' ? this : { data: [] } },
          limit() { return { data: table === 'job_queue' && busy ? [{}] : [] } },
          insert() { return this },
          single() { return { data: { id: id || 'raw' } } },
        }
      } } },
      '../lib/jobs/generate-from-suggestion': { generateFromSuggestion(id: string) {
        generated.push(id)
        return { article: { id, published } }
      } },
      '../lib/telegram-article-card': { buildArticleCardMessage: ({ id }: { id: string }) => ({ text: id }) },
      '../lib/telegram': { sendTelegramMessage(_token: string, _chat: string, id: string) {
        assert.equal(ledger().find(item => item.id === id)?.delivery, 'reserved')
        messages.push(id)
        if (uncertain) throw Error('unknown receipt')
      } },
    }
    await runInNewContext(cli, {
      Date: Clock, process, exports: {}, require: (name: string) => dependencies[name],
      console: { log() {}, error() {} },
    })
    return process.exitCode
  }
  return { run, messages, generated, ledger }
}

test('expansion freezes ten KST items, reserves before sending and never resends on resume', async () => {
  const h = fixture()
  assert.equal(await h.run(), 0)
  assert.equal(h.ledger().length, 10)
  assert.ok(h.ledger().every(item => item.delivery === 'sent'))
  assert.equal(await h.run(), 0)
  assert.equal(h.generated.length, 10)
  assert.equal(h.messages.length, 10)
})

test('expansion preserves the frozen selection when the queue is busy', async () => {
  const h = fixture()
  assert.equal(await h.run({ busy: true }), 1)
  const ids = h.ledger().map(item => item.id)
  assert.equal(ids.length, 10)
  assert.equal(h.generated.length, 0)
  assert.equal(await h.run(), 0)
  assert.deepEqual(h.generated, ids)
})

test('uncertain Telegram delivery must not be retried automatically', async () => {
  const h = fixture()
  assert.equal(await h.run({ uncertain: true }), 1)
  assert.equal(h.messages.length, 10)
  assert.ok(h.ledger().every(item => item.delivery === 'reserved'))
  assert.equal(await h.run(), 1)
  assert.equal(h.messages.length, 10)
})

test('expansion refuses to deliver an article returned as published', async () => {
  const h = fixture()
  assert.equal(await h.run({ published: true }), 1)
  assert.equal(h.generated.length, 10)
  assert.equal(h.messages.length, 0)
})
