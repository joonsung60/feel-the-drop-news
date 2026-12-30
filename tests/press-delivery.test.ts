import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { readTelegramReceipt, TelegramDeliveryError } from '../lib/telegram'

const compiled = ts.transpileModule(readFileSync('worker/press-delivery.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function harness(recipients = '123') {
  type Row = Record<string, unknown>
  const sources: Row[] = [{ id: 'old-source', external_key: 'gmail:press:mailbox:old-thread', status: 'generated',
    press_metadata: { messageIds: ['legacy'], errors: [] } }]
  const rows: Record<string, Row[]> = { text_sources: sources, press_message_delivery: [], articles: [{ id: 'draft', published: false }] }
  const actions: string[] = []
  let labelFailure = true
  let ready = true
  let send: (chat: string) => Promise<number> = async () => 42
  const db = { from: (table: string) => {
    let result = () => rows[table]
    let update: Row | undefined
    function filter(predicate: (row: Row) => boolean) { const previous = result; result = () => previous().filter(predicate) }
    function selected() {
      const row = result()[0]
      if (update && row) Object.assign(row, structuredClone(update))
      return { data: row ? structuredClone(row) : null, error: null }
    }
    const query = {
      select: () => query,
      eq: (field: string, value: unknown) => { filter(row => field === 'telegram_sent' ? JSON.stringify(row[field]) === value : row[field] === value); return query },
      not: (field: string) => { filter(row => row[field] != null); return query },
      is: (field: string) => { filter(row => row[field] == null); return query },
      insert: (row: Row) => {
        const entry = { id: 'new-source', telegram_sent: {}, ...structuredClone(row) }
        rows[table].push(entry)
        result = () => [entry]
        return query
      },
      update: (fields: Row) => { update = fields; return query },
      single: async () => selected(),
      maybeSingle: async () => selected(),
      then: (resolve: (value: unknown) => unknown) => resolve({ data: structuredClone(result()), error: null }),
    }
    return query
  } }
  const gmail = {
    labels: async () => [{ name: 'PR/READY', id: 'ready' }, { name: 'PR/DONE', id: 'done' }],
    readyMessages: async () => ready ? [{ id: 'new', threadId: 'new-thread' }, { id: 'legacy', threadId: 'old-thread' }] : [],
    message: async (id: string) => { actions.push('body:' + id); return { id, labelIds: ['ready'] } },
    messageLabels: async () => ({ labelIds: [ready ? 'ready' : 'done'] }),
    markDone: async (id: string) => {
      actions.push('label:' + id)
      if (labelFailure) throw new Error('fixture Gmail failure')
      ready = false
    },
  }
  const deps: Record<string, unknown> = {
    '../lib/supabase-admin': { supabaseAdmin: db }, '../lib/press-release': {},
    '../lib/telegram': { TelegramDeliveryError, sendTelegramMessageWithReceipt: async (_token: string, chat: string) => { actions.push('telegram:' + chat); return send(chat) } },
    './press-alerts': { writePressAlert: async (kind: string, _id: string, _article: string, recipient: number) => { actions.push(`alert:${kind}:${recipient}`) } },
    './press-materials': { collectThreadMaterials: async () => ({ rawText: '기사 재료', metadata: { messageIds: ['new'] }, errors: [] }) },
    './gmail-press': { gmailAccessToken: async () => 'fixture', createGmailClient: () => gmail,
      PRESS_LABEL: 'PR/READY', PRESS_DONE_LABEL: 'PR/DONE', PRESS_MAILBOX: 'mailbox' },
  }
  const exported = {} as typeof import('../worker/press-delivery')
  runInNewContext(compiled, { exports: exported, require: (name: string) => deps[name], fetch, Error,
    process: { env: { BOT_TOKEN: 'fixture', ALLOWED_USERS: recipients } }, console: { log() {}, error() {} } })
  const run = () => exported.runPressDelivery(undefined, async id => { actions.push('queue:' + id) })
  const generated = () => Object.assign(sources[1], { status: 'generated', generated_article_id: 'draft' })
  return { run, generated, rows, actions, exported, allowLabel: () => { labelFailure = false },
    setSend: (fn: typeof send) => { send = fn } }
}

test('scheduled intake resumes at failed Gmail label write, skips legacy and reads no old message body', async () => {
  const { run, generated, rows, actions, allowLabel } = harness()
  assert.equal((await run()).failures, 0)
  generated()
  assert.equal((await run()).failures, 1)
  assert.equal(rows.press_message_delivery[0].last_error, 'fixture Gmail failure')
  allowLabel()
  assert.equal((await run()).failures, 0)
  assert.equal((await run()).threads, 0)
  assert.deepEqual(actions, ['body:new', 'queue:new-source', 'telegram:123', 'label:new', 'label:new'])
  assert.match((rows.press_message_delivery[0].telegram_sent as Record<string, string>)['123'], /^api:42:/)
  assert.ok(rows.press_message_delivery[0].labels_done_at)
})

test('uncertain result blocks DONE and resending until the editor confirms received or not received', async () => {
  for (const resolution of ['received', 'not-received'] as const) {
    const h = harness()
    await h.run()
    h.generated()
    h.allowLabel()
    h.setSend(async () => { throw new Error('timeout') })
    assert.equal((await h.run()).failures, 1)
    assert.equal((await h.run()).failures, 1)
    assert.equal(h.actions.filter(a => a === 'telegram:123').length, 1)
    assert.ok(h.actions.includes('alert:telegram-unknown:1'))
    assert.ok(!h.actions.includes('label:new'))
    await assert.rejects(h.exported.managePressTelegram('new', resolution, 1), /2분/)
    h.rows.press_message_delivery[0].telegram_sent = { '123': 'sending' } // Legacy Casefit state.
    await h.exported.managePressTelegram('new', resolution, 1)
    assert.ok(!h.actions.includes('label:new'))
    h.setSend(async () => 43)
    assert.equal((await h.run()).failures, 0)
    assert.equal(h.actions.filter(a => a === 'telegram:123').length, resolution === 'received' ? 1 : 2)
    assert.equal(h.actions.filter(a => a === 'label:new').length, 1)
    assert.equal(h.rows.articles[0].published, false)
  }
})

test('confirmed refusal retries only the rejected recipient and compare-and-set prevents concurrent duplicate send', async () => {
  const h = harness('123,456')
  await h.run()
  h.generated()
  h.allowLabel()
  h.setSend(async chat => { if (chat === '123') throw new TelegramDeliveryError('rejected', true); return 42 })
  assert.equal((await h.run()).failures, 1)
  assert.ok(h.actions.includes('alert:telegram-rejected:1'))
  assert.ok(!h.actions.includes('label:new'))
  h.setSend(async () => 43)
  await Promise.all([h.run(), h.run()])
  assert.equal(h.actions.filter(a => a === 'telegram:123').length, 2)
  assert.equal(h.actions.filter(a => a === 'telegram:456').length, 1)
  assert.equal(h.actions.filter(a => a === 'label:new').length, 1)
})

test('Telegram receipt requires success, the expected chat and a message ID; only structured 4xx is a rejection', () => {
  assert.equal(readTelegramReceipt(200, '{"ok":true,"result":{"message_id":91,"chat":{"id":123}}}', '123'), 91)
  assert.throws(() => readTelegramReceipt(429, '{"ok":false,"error_code":429}', '123'), { rejected: true })
  for (const [status, payload] of [[502, '{"ok":false,"error_code":502}'], [403, 'proxy refusal'],
    [200, '{"ok":true,"result":{"message_id":91,"chat":{"id":456}}}'], [200, '{"ok":true,"result":{"chat":{"id":123}}}']] as const) {
    assert.throws(() => readTelegramReceipt(status, payload, '123'), { rejected: false })
  }
})
