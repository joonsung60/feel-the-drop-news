import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const compiled = ts.transpileModule(readFileSync('worker/press-delivery.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

test('scheduled intake resumes at failed Gmail label write, skips legacy and reads no old message body', async () => {
  type Row = Record<string, unknown>
  const sources: Row[] = [{ id: 'old-source', external_key: 'gmail:press:mailbox:old-thread', status: 'generated',
    press_metadata: { messageIds: ['legacy'], errors: [] } }]
  const rows: Record<string, Row[]> = { text_sources: sources, press_message_delivery: [], articles: [{ id: 'draft', published: false }] }
  const actions: string[] = []
  let labelFailure = true
  let ready = true
  const db = { from: (table: string) => {
    let result = rows[table]
    let update: Row | undefined
    const query = {
      select: () => query,
      eq: (field: string, value: unknown) => { result = result.filter(row => row[field] === value); return query },
      not: (field: string) => { result = result.filter(row => row[field] != null); return query },
      is: (field: string) => { result = result.filter(row => row[field] == null); return query },
      insert: (row: Row) => {
        const entry = { id: 'new-source', telegram_sent: {}, ...structuredClone(row) }
        rows[table].push(entry)
        result = [entry]
        return query
      },
      update: (fields: Row) => { update = fields; return query },
      single: async () => {
        if (update) Object.assign(result[0], structuredClone(update))
        return { data: structuredClone(result[0]), error: null }
      },
      maybeSingle: async () => ({ data: result[0] ? structuredClone(result[0]) : null, error: null }),
      then: (resolve: (value: unknown) => unknown) => resolve({ data: structuredClone(result), error: null }),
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
    '../lib/telegram': { sendTelegramMessage: async () => { actions.push('telegram') } },
    './press-materials': { collectThreadMaterials: async () => ({ rawText: '기사 재료', metadata: { messageIds: ['new'] }, errors: [] }) },
    './gmail-press': { gmailAccessToken: async () => 'fixture', createGmailClient: () => gmail,
      PRESS_LABEL: 'PR/READY', PRESS_DONE_LABEL: 'PR/DONE', PRESS_MAILBOX: 'mailbox' },
  }
  const exported = {} as typeof import('../worker/press-delivery')
  runInNewContext(compiled, { exports: exported, require: (name: string) => deps[name], fetch, Error,
    process: { env: { BOT_TOKEN: 'fixture', ALLOWED_USERS: '123' } }, console: { log() {}, error() {} } })
  const run = () => exported.runPressDelivery(undefined, async id => { actions.push('queue:' + id) })
  assert.equal((await run()).failures, 0)
  Object.assign(sources[1], { status: 'generated', generated_article_id: 'draft' })
  assert.equal((await run()).failures, 1)
  assert.equal(rows.press_message_delivery[0].last_error, 'fixture Gmail failure')
  labelFailure = false
  assert.equal((await run()).failures, 0)
  assert.equal((await run()).threads, 0)
  assert.deepEqual(actions, ['body:new', 'queue:new-source', 'telegram', 'label:new', 'label:new'])
  assert.ok(rows.press_message_delivery[0].labels_done_at)
})
