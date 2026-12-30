import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseDailyPipelineMode } from '../lib/daily-pipeline'

test('manual is independent and accepts an idempotent request UUID', () => {
  const id = 'e39aedc8-e536-4aa3-ace7-004912bf5120'
  assert.deepEqual(parseDailyPipelineMode(['--manual']), { kind: 'manual' })
  assert.deepEqual(parseDailyPipelineMode(['--manual', id]), { kind: 'manual', runId: id })
  assert.throws(() => parseDailyPipelineMode(['--manual', '2026-09-17']))
  assert.throws(() => parseDailyPipelineMode(['--manual', id, '--retry-failed']))
  assert.deepEqual(parseDailyPipelineMode([]), { kind: 'normal', retryFailed: false })
})

test('scheduled catch-up excludes manual records and recovery preserves request identity', () => {
  const source = readFileSync('scripts/daily-pipeline.ts', 'utf8')
  assert.match(source, /shouldCatchUpToday\(runs.filter\(\(run\) => !run.manual_request_id\), now\)/)
  assert.match(source, /main\(true, candidate.run_date, candidate.manual_request_id \?\? undefined\)/)
})

test('manual service cannot consume scheduled service or change timer', () => {
  const source = readFileSync('ops/systemd/feel-the-drop-manual@.service', 'utf8')
  assert.match(source, /--manual %i/)
  assert.doesNotMatch(source, /OnCalendar|WantedBy|ExecStart=.*systemctl/)
})

test('manual scope preserves suggestions and keeps scheduled uniqueness', () => {
  const sql = readFileSync('supabase/migrations/20260916151731_separate_manual_pipeline_runs.sql', 'utf8')
  assert.match(sql, /on conflict \(run_date, run_kind\) where manual_request_id is null/)
  assert.match(sql, /parent.manual_request_id/)
  assert.match(sql, /manual preserves existing suggestions/)
  assert.match(sql, /pg_advisory_xact_lock/)
  assert.match(sql, /from public, anon, authenticated/)
})
