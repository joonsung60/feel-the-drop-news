export type RecoveryRun = {
  id: string
  run_date: string
  status: string
  runner_lock_token: string | null
  runner_lease_expires_at: string | null
  updated_at: string
  clear_result: unknown
  collect_result: unknown
  suggest_result: unknown
  selected_count: number
  success_count: number
  failure_count: number
}

export function recoveryDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
}

export function canRecoverRun(run: RecoveryRun, now: Date): boolean {
  if (!['clearing', 'collecting', 'suggesting', 'enqueueing', 'waiting', 'failed', 'timed_out'].includes(run.status)) return false
  if (run.run_date > recoveryDate(now)) return false
  if (run.runner_lock_token || run.runner_lease_expires_at) {
    const expires = Date.parse(run.runner_lease_expires_at ?? '')
    if (!Number.isFinite(expires) || expires >= now.getTime()) return false
  }
  const updated = Date.parse(run.updated_at)
  if (!Number.isFinite(updated) || now.getTime() - updated < 10 * 60_000) return false
  // A fully aggregated all-failed batch is terminal, not an interrupted runner.
  if (run.status === 'failed' && run.selected_count > 0 &&
      run.success_count + run.failure_count >= run.selected_count) return false
  // Never clear today's pending suggestions to rebuild an older day's inputs.
  return run.run_date === recoveryDate(now) ||
    Boolean(run.clear_result && run.collect_result && run.suggest_result)
}

export function shouldCatchUpToday(runs: RecoveryRun[], now: Date): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul', hour: '2-digit', hourCycle: 'h23',
  }).format(now))
  return hour >= 15 && !runs.some((run) => run.run_date === recoveryDate(now))
}
