import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { parsePublishNumbers } from '../lib/daily-pipeline'

type Row = Record<string, unknown>
const source = readFileSync('app/api/articles/publish-batch/route.ts', 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText

// Execute the actual route with isolated, in-memory dependencies: no real
// article writes, Telegram messages or Cloudflare deploy hooks.
function harness(options: {
  runs?: Row[]; items?: Row[]; prepareError?: string; batchError?: string
} = {}) {
  const runs = options.runs ?? [
    { id: 'old-rss', status: 'succeeded', run_kind: 'rss' },
    { id: 'new-correspondent', status: 'succeeded', run_kind: 'correspondent' },
    { id: 'manual', status: 'partial', manual_request_id: 'manual' },
  ]
  const items = options.items ?? runs.map(run => ({
    run_id: run.id, display_order: 3, article_id: run.id + '-article', status: 'done',
  }))
  const prepared: string[] = []
  const batches: unknown[] = []
  const deploys: string[] = []
  const dependencies: Record<string, unknown> = {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status: number }) => ({
      status: init?.status ?? 200, body,
    }) } },
    '@/lib/daily-pipeline': { parsePublishNumbers },
    '@/lib/supabase-admin': { supabaseAdmin: { from: (table: string) => {
      let rows = table === 'daily_pipeline_runs' ? runs : items
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { rows = rows.filter(r => r[key] === value); return query },
        in: (key: string, values: unknown[]) => { rows = rows.filter(r => values.includes(r[key])); return query },
        not: (key: string, _operator: string, value: unknown) => { rows = rows.filter(r => r[key] !== value); return query },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (result: unknown) => unknown) => resolve({ data: rows, error: null }),
      }
      return query
    } } },
    '@/lib/publish-service': {
      prepareArticlePublish: async (id: string) => {
        prepared.push(id)
        return options.prepareError
          ? { status: 409, body: { error: options.prepareError } }
          : { article: { id } }
      },
      isPublishError: (result: Row) => 'status' in result,
      executePreparedPublishBatch: async (articles: unknown, daily: unknown) => {
        batches.push(JSON.parse(JSON.stringify(daily)))
        return { articles, error: options.batchError ?? null }
      },
    },
    '@/lib/daily-deploy': { finalizeDailyDeploy: async (id: string) => {
      deploys.push(id)
      return { status: 'not_claimed' }
    } },
  }
  const exports: { POST?: (req: unknown) => Promise<{ status: number }> } = {}
  runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      assert.ok(name in dependencies, name)
      return dependencies[name]
    },
  })
  return {
    request: (runId: string, numbers = '3') => exports.POST!({ json: async () => ({ runId, numbers }) }),
    prepared, batches, deploys,
  }
}

for (const runId of ['old-rss', 'new-correspondent', 'manual']) {
  test('newer/different runs do not invalidate the requested run: ' + runId, async () => {
    const h = harness()
    assert.equal((await h.request(runId)).status, 200)
    assert.deepEqual(h.prepared, [runId + '-article'])
    assert.deepEqual(h.batches, [{ runId, displayOrders: [3] }])
    assert.deepEqual(h.deploys, [runId])
  })
}

test('missing run returns 404 without publishing', async () => {
  const h = harness()
  assert.equal((await h.request('missing')).status, 404)
  assert.equal(h.batches.length, 0)
})

for (const status of ['waiting', 'collecting', 'failed', 'timed_out']) {
  test('unfinished/failed run is rejected: ' + status, async () => {
    const h = harness({ runs: [{ id: 'old-rss', status }] })
    assert.equal((await h.request('old-rss')).status, 409)
    assert.equal(h.prepared.length, 0)
  })
}

for (const status of ['deleted', 'published', 'failed']) {
  test('non-draft item is rejected: ' + status, async () => {
    const h = harness({ items: [{ run_id: 'old-rss', display_order: 3, article_id: 'a', status }] })
    assert.equal((await h.request('old-rss')).status, 409)
    assert.equal(h.batches.length, 0)
  })
}

test('number belonging only to another run rejects the entire batch', async () => {
  const h = harness({ items: [
    { run_id: 'old-rss', display_order: 3, article_id: 'a', status: 'done' },
    { run_id: 'new-correspondent', display_order: 4, article_id: 'b', status: 'done' },
  ] })
  assert.equal((await h.request('old-rss', '3,4')).status, 409)
  assert.equal(h.prepared.length, 0)
  assert.equal(h.batches.length, 0)
})

test('article validation failure prevents batch publication', async () => {
  const h = harness({ prepareError: 'already published or invalid content' })
  assert.equal((await h.request('old-rss')).status, 409)
  assert.equal(h.batches.length, 0)
  assert.equal(h.deploys.length, 0)
})

test('atomic RPC conflict prevents deploy', async () => {
  const h = harness({ batchError: 'article changed during review' })
  assert.equal((await h.request('old-rss')).status, 409)
  assert.equal(h.deploys.length, 0)
})

test('malformed selection is rejected before publication', async () => {
  const h = harness()
  assert.equal((await h.request('old-rss', '3,no')).status, 400)
  assert.equal(h.batches.length, 0)
})
