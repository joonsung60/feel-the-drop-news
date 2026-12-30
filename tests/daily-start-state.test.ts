import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { acquisitionMissReason } from '../lib/daily-start-state'

test('missing date after acquire denial is blocked, not completed', () => {
  assert.equal(acquisitionMissReason(null, false), 'blocked')
})
test('expired or ambiguous ownership is blocked', () => {
  for (const lease of [null, 'invalid', '2026-09-17T05:31:30+09:00']) {
    assert.equal(acquisitionMissReason({ status: 'collecting', runner_lease_expires_at: lease }, false,
      Date.parse('2026-09-22T17:00:00+09:00')), 'blocked')
  }
})
test('live same-run owner and terminal records are distinct', () => {
  assert.equal(acquisitionMissReason({ status: 'waiting', runner_lease_expires_at: '2099-01-01' }, false), 'active')
  for (const status of ['succeeded', 'partial']) {
    assert.equal(acquisitionMissReason({ status, runner_lease_expires_at: null }, true), 'completed')
  }
  assert.equal(acquisitionMissReason({ status: 'failed', runner_lease_expires_at: null }, false), 'completed')
  assert.equal(acquisitionMissReason({ status: 'failed', runner_lease_expires_at: null }, true), 'blocked')
})
test('cleanup runs before dispatch, but not for dry-run or notify-only', () => {
  const source = readFileSync('scripts/daily-pipeline.ts', 'utf8')
  const entry = source.slice(source.indexOf('async function entrypoint'))
  assert.match(entry, /mode.kind !== 'notify-only'.*mode.kind === 'recover-pending' && mode.dryRun/)
  assert.ok(entry.indexOf('await reapInterruptedCorrespondents()') < entry.indexOf('await main('))
})
test('interruption notices are acknowledged only after Telegram accepts them', () => {
  const source = readFileSync('scripts/daily-pipeline.ts', 'utf8')
  const cleanup = source.slice(source.indexOf('async function reapInterruptedCorrespondents'), source.indexOf('async function main'))
  assert.match(cleanup, /is\('interruption_notified_at', null\)/)
  assert.ok(cleanup.indexOf('await notify(') < cleanup.indexOf('interruption_notified_at: new Date'))
  assert.match(cleanup, /다음 점검에서 재시도/)
})
