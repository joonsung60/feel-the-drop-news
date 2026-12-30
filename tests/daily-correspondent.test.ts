import assert from 'node:assert/strict'
import test from 'node:test'
import { runCorrespondentStages, validateCorrespondentCollection } from '../lib/daily-correspondent'

const collection = { ingestionRunId: 'run', inserted: 2, errors: 0, beats: {} }

function harness(options: { errors?: number; inserted?: number; failAt?: string; suggestions?: number[] } = {}) {
  const calls: string[] = []
  const step = async (name: string) => {
    calls.push(name)
    if (name === options.failAt) throw new Error(name)
  }
  const dependencies = {
    collect: async () => { await step('collect'); return { ...collection, errors: options.errors ?? 0, inserted: options.inserted ?? 2 } },
    saveCollection: async () => step('save'),
    suggest: async () => { await step('suggest'); return options.suggestions ?? [1, 2] },
    generate: async (items: number[]) => { await step('generate'); calls.push('items:' + items.length) },
    finish: async () => step('finish'),
    fail: async (stage: string) => { calls.push('failed:' + stage) },
  }
  return { calls, dependencies }
}

test('collection is saved before suggesting; all generation finishes before notification', async () => {
  const h = harness()
  await runCorrespondentStages(h.dependencies)
  assert.deepEqual(h.calls, ['collect', 'save', 'suggest', 'generate', 'items:2', 'finish'])
})

test('zero candidates completes through result notification', async () => {
  const h = harness({ inserted: 0, suggestions: [] })
  await runCorrespondentStages(h.dependencies)
  assert.deepEqual(h.calls, ['collect', 'save', 'suggest', 'generate', 'items:0', 'finish'])
})

test('partial collection retains usable inserts and finishes', async () => {
  const h = harness({ errors: 3, inserted: 1 })
  await runCorrespondentStages(h.dependencies)
  assert.equal(h.calls.at(-1), 'finish')
})

test('entire collection failure is recorded and never starts Suggest', async () => {
  const h = harness({ errors: 3, inserted: 0 })
  await assert.rejects(runCorrespondentStages(h.dependencies))
  assert.deepEqual(h.calls, ['collect', 'save', 'failed:collect'])
})

for (const [failAt, stage] of [['collect', 'collect'], ['save', 'collect'], ['suggest', 'suggest'], ['generate', 'generation'], ['finish', 'notification']]) {
  test(`${failAt} failure stops subsequent stages and records ${stage}`, async () => {
    const h = harness({ failAt })
    await assert.rejects(runCorrespondentStages(h.dependencies))
    assert.equal(h.calls.at(-1), 'failed:' + stage)
    assert.equal(h.calls.includes('finish'), failAt === 'finish')
  })
}

test('collection result must match durable ingestion ID and contain valid counts', () => {
  assert.deepEqual(validateCorrespondentCollection(collection, 'run'), collection)
  assert.throws(() => validateCorrespondentCollection(collection, 'other'))
  assert.throws(() => validateCorrespondentCollection({ ...collection, errors: -1 }, 'run'))
})

test('reviewed completed parents are never reaggregated by recovery or resume', async () => {
  const { canRecoverRun } = await import('../lib/daily-recovery')
  const { assertResumeCandidate } = await import('../lib/daily-pipeline')
  for (const status of ['succeeded', 'partial']) {
    const run = {
      id: '10000000-0000-4000-8000-000000000001',
      run_date: '2026-09-13', status,
      runner_lock_token: null, runner_lease_expires_at: null,
      updated_at: '2026-09-13T08:00:00Z', completed_at: '2026-09-13T08:00:00Z',
      clear_result: {}, collect_result: {}, suggest_result: {},
      selected_count: 3, success_count: status === 'partial' ? 2 : 3,
      failure_count: status === 'partial' ? 1 : 0,
    }
    assert.equal(canRecoverRun(run, new Date('2026-09-14T08:00:00Z')), false)
    assert.throws(() => assertResumeCandidate(run, run.id), /완료된 daily run/)
  }
})

test('explicit followup mode targets one UUID and never accepts mixed modes', async () => {
  const { parseDailyPipelineMode } = await import('../lib/daily-pipeline')
  const id = '10000000-0000-4000-8000-000000000001'
  assert.deepEqual(parseDailyPipelineMode(['--follow-correspondent', id]), {
    kind: 'follow-correspondent', runId: id,
  })
  assert.throws(() => parseDailyPipelineMode(['--follow-correspondent', 'bad']))
  assert.throws(() => parseDailyPipelineMode(['--follow-correspondent', id, '--notify-only']))
  assert.deepEqual(parseDailyPipelineMode(['--notify-only', id]), { kind: 'notify-only', runId: id })
})

test('explicit followup dispatch does not collect RSS, finish RSS or set its notification marker', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../scripts/daily-pipeline.ts', import.meta.url), 'utf8')
  const branch = source.slice(source.indexOf("if (mode.kind === 'follow-correspondent')"),
    source.indexOf("if (mode.kind === 'notify-only')"))
  assert.match(branch, /await followCorrespondent\(mode.runId\)/)
  assert.match(branch, /if \(!CORRESPONDENT_ENABLED\) throw/)
  assert.doesNotMatch(branch, /notification_completed_at|notifyRun|await main|await finish/)
})

test('explicit collection resume validates UUID and excludes mixed modes', async () => {
  const { parseDailyPipelineMode } = await import('../lib/daily-pipeline')
  const id = '10000000-0000-4000-8000-000000000001'
  assert.deepEqual(parseDailyPipelineMode(['--resume-correspondent', id]), { kind: 'resume-correspondent', runId: id })
  assert.throws(() => parseDailyPipelineMode(['--resume-correspondent', 'bad']))
  assert.throws(() => parseDailyPipelineMode(['--resume-correspondent', id, '--retry-failed']))
})

for (const cooperative of [true, false]) {
  test(`collection deadline ${cooperative ? 'allows cleanup' : 'kills unresponsive child'}`, async () => {
    const { spawn } = await import('node:child_process')
    const { waitForCorrespondentProcess } = await import('../lib/daily-correspondent')
    const child = spawn(process.execPath, ['-e',
      `process.on('SIGTERM', () => { ${cooperative ? 'setTimeout(() => process.exit(0), 20)' : ''} }); process.send('ready'); setInterval(() => {}, 1000)`,
    ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    try {
      await new Promise<void>((resolve, reject) => { child.once('message', () => resolve()); child.once('error', reject) })
      const result = waitForCorrespondentProcess(child, 20, 100)
      if (cooperative) await result
      else await assert.rejects(result, /SIGKILL forced=true/)
      assert.notEqual(child.exitCode ?? child.signalCode, null)
    } finally { child.kill('SIGKILL') }
  })
}
