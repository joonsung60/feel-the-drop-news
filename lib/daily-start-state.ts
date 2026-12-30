type ExistingRun = { status: string; runner_lease_expires_at: string | null }

export function acquisitionMissReason(
  run: ExistingRun | null, allowTerminalRetry: boolean, now = Date.now(),
): 'completed' | 'active' | 'blocked' {
  if (run && (['succeeded', 'partial'].includes(run.status) ||
      (!allowTerminalRetry && ['failed', 'timed_out'].includes(run.status)))) return 'completed'
  if (run && ['clearing', 'collecting', 'suggesting', 'enqueueing', 'waiting'].includes(run.status) &&
      Date.parse(run.runner_lease_expires_at ?? '') > now) return 'active'
  return 'blocked'
}
