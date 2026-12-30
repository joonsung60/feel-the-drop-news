import assert from 'node:assert/strict'
import test from 'node:test'
import { canRecoverRun, recoveryDate, shouldCatchUpToday, type RecoveryRun } from '../lib/daily-recovery'
import { aggregateJob, classifyRun, parseDailyPipelineMode } from '../lib/daily-pipeline'

const now = new Date('2026-09-13T20:30:00+09:00')
const run: RecoveryRun = {
  id: 'run', run_date: '2026-09-13', status: 'timed_out',
  runner_lock_token: null, runner_lease_expires_at: null,
  updated_at: '2026-09-13T19:05:00+09:00',
  clear_result: {}, collect_result: {}, suggest_result: {},
  selected_count: 15, success_count: 0, failure_count: 0,
}

test('집계 timeout 이후 완료된 기존 job은 재생성 없이 최종 집계할 수 있다', () => {
  assert.equal(canRecoverRun(run, now), true)
  const jobs = Array.from({ length: 15 }, (_, index) => aggregateJob({
    id: String(index), status: index === 0 ? 'failed' : 'done',
    result: { article: { id: `article-${index}` } }, error_message: null,
  }))
  assert.equal(classifyRun(15, jobs.filter((job) => job.status === 'done').length, 1), 'partial')
  assert.equal(canRecoverRun({ ...run, status: 'partial', success_count: 14, failure_count: 1 }, now), false)
})

test('재부팅으로 남은 활성 lease는 만료 전까지 다른 runner가 가져가지 않는다', () => {
  const locked = { ...run, status: 'waiting', runner_lock_token: 'owner' }
  for (const expires of [null, 'bad-date', now.toISOString(), '2026-09-14T00:00:00+09:00']) {
    assert.equal(canRecoverRun({ ...locked, runner_lease_expires_at: expires }, now), false)
  }
  assert.equal(canRecoverRun({ ...locked, runner_lease_expires_at: '2026-09-13T20:00:00+09:00' }, now), true)
})

test('완료와 전체 생성 실패는 매번 다시 열지 않는다', () => {
  for (const status of ['succeeded', 'partial', 'unknown']) {
    assert.equal(canRecoverRun({ ...run, status }, now), false)
  }
  assert.equal(canRecoverRun({ ...run, status: 'failed', failure_count: 15 }, now), false)
  assert.equal(canRecoverRun({ ...run, status: 'failed' }, now), true)
})

test('실패 직후 최소 10분을 기다리고 잘못된 timestamp는 거부한다', () => {
  for (const updated_at of [now.toISOString(), 'invalid', '2026-09-14T00:00:00+09:00']) {
    assert.equal(canRecoverRun({ ...run, updated_at }, now), false)
  }
  assert.equal(canRecoverRun({ ...run, updated_at: '2026-09-13T20:20:00+09:00' }, now), true)
})

test('자정을 넘긴 이전 실행은 저장된 입력이 모두 있을 때만 재개한다', () => {
  const yesterday = { ...run, run_date: '2026-09-12' }
  assert.equal(canRecoverRun(yesterday, now), true)
  assert.equal(canRecoverRun({ ...yesterday, clear_result: null }, now), false)
  assert.equal(canRecoverRun({ ...yesterday, collect_result: null }, now), false)
  assert.equal(canRecoverRun({ ...yesterday, suggest_result: null }, now), false)
  assert.equal(canRecoverRun({ ...run, run_date: '2026-09-14' }, now), false)
})

test('당일 수집/제안 실패는 저장된 단계에서 재시도한다', () => {
  assert.equal(canRecoverRun({ ...run, clear_result: null, collect_result: null, suggest_result: null }, now), true)
})

test('15시 이후 누락 실행만 보충하며 17시 이후에도 동작한다', () => {
  assert.equal(shouldCatchUpToday([], new Date('2026-09-13T14:59:59+09:00')), false)
  assert.equal(shouldCatchUpToday([], new Date('2026-09-13T15:00:00+09:00')), true)
  assert.equal(shouldCatchUpToday([], now), true)
  assert.equal(shouldCatchUpToday([run], now), false)
  assert.equal(shouldCatchUpToday([{ ...run, status: 'partial' }], now), false)
  assert.equal(shouldCatchUpToday([run], new Date('2026-09-14T00:00:00+09:00')), false)
  assert.equal(recoveryDate(new Date('2026-09-13T15:00:00Z')), '2026-09-14')
})

test('복구 dry-run은 독립 모드이며 다른 명령과 혼합할 수 없다', () => {
  assert.deepEqual(parseDailyPipelineMode(['--recover-pending']), { kind: 'recover-pending', dryRun: false })
  assert.deepEqual(parseDailyPipelineMode(['--recover-pending', '--dry-run']), { kind: 'recover-pending', dryRun: true })
  assert.throws(() => parseDailyPipelineMode(['--recover-pending', '--retry-failed']))
  assert.throws(() => parseDailyPipelineMode(['--recover-pending', '--dry-run', 'extra']))
})
