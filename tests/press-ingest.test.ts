import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as press from '../lib/press-release'
import * as materials from '../worker/press-materials'
import { PRESS_MAILBOX } from '../worker/gmail-press'

const compiled = ts.transpileModule(readFileSync('worker/press-ingest.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText

test('repeated labelled Gmail intake uses one existing Text Source and one job key', async () => {
  type Row = Record<string, unknown>
  const rows: Record<string, Row[]> = { text_sources: [], job_queue: [], daily_pipeline_runs: [] }
  let materialCount = 0
  const thread = {
    id: 'thread1', messages: [{ id: 'm1', labelIds: ['ready'], payload: { mimeType: 'text/plain', body: {
      data: Buffer.from('자료 제공: Agency\n엠바고: 없음\n신곡 기사화 요청 및 원문 자료').toString('base64url'),
    } } }],
  }
  const db = {
    from: (table: string) => {
      let filtered = rows[table]
      let inserted: Row | null = null
      let insertionError: Row | null = null
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { filtered = filtered.filter(row => row[key] === value); return query },
        in: () => query, gt: () => query, limit: () => query,
        insert: (row: Row) => {
          if (table === 'job_queue' && rows[table].some(item => item.idempotency_key === row.idempotency_key)) {
            insertionError = { code: '23505' }
          } else {
            inserted = { ...row, id: 'source-fixture' }
            rows[table].push(inserted)
          }
          return query
        },
        single: async () => ({ data: inserted, error: insertionError }),
        maybeSingle: async () => ({ data: filtered[0] ?? null, error: null }),
        then: (resolve: (value: unknown) => unknown) => resolve({ data: filtered, error: insertionError }),
      }
      return query
    },
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
  }
  const deps: Record<string, unknown> = {
    './bootstrap': {}, '../lib/supabase-admin': { supabaseAdmin: db }, '../lib/press-release': press,
    '../lib/telegram': { notifyConfiguredTelegramUsers: async () => {} },
    './press-materials': {
      collectThreadMaterials: async (...args: Parameters<typeof materials.collectThreadMaterials>) => {
        materialCount++
        return materials.collectThreadMaterials(...args)
      },
    },
    './gmail-press': { PRESS_MAILBOX, gmailAccessToken: async () => 'fixture-token', createGmailClient: () => ({
      readyThreads: async () => [thread], attachment: async () => { throw new Error('unexpected attachment') },
    }) },
  }
  const exported = {} as typeof import('../worker/press-ingest')
  runInNewContext(compiled, {
    exports: exported, module: { exports: exported }, process: { argv: [] },
    console: { log: () => {}, error: () => {} },
    require: (name: string) => { assert.ok(name in deps, name); return deps[name] },
  })
  await exported.runPressIngestion()
  await exported.runPressIngestion()
  assert.equal(materialCount, 1)
  assert.equal(rows.text_sources.length, 1)
  assert.equal(rows.job_queue.length, 1)
  assert.equal(rows.job_queue[0].job_type, 'generate_from_text_source')
  assert.equal(rows.job_queue[0].idempotency_key, 'press:source-fixture')
})
