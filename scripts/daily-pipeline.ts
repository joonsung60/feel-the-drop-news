import { randomUUID } from 'node:crypto'
import { acquisitionMissReason } from '../lib/daily-start-state'
import { collectCorrespondent, runCorrespondentStages, validateCorrespondentCollection } from '../lib/daily-correspondent'
import { canRecoverRun, recoveryDate, shouldCatchUpToday, type RecoveryRun } from '../lib/daily-recovery'
import { loadEnvConfig } from '@next/env'
import { createClient } from '@supabase/supabase-js'
import {
  aggregateJob,
  assertResumeCandidate,
  classifyRun,
  hasQueuedJobs,
  parseDailyPipelineMode,
  type ResumeCandidate,
} from '../lib/daily-pipeline'
import { prepareDailyNotification, type NotificationItem, type NotificationRun } from '../lib/daily-notification'
import { sendTelegramMessage } from '../lib/telegram'
import { buildArticleCardMessage } from '../lib/telegram-article-card'
import { formatErrorWithCause, requestWithExplicitTimeout } from '../lib/long-running-http'

loadEnvConfig(process.cwd())

const CORRESPONDENT_ENABLED = process.env.DAILY_CORRESPONDENT_ENABLED === 'true'
const API_BASE_URL = process.env.LOCAL_API ?? 'http://127.0.0.1:3001'
const AUTO_DRAFT_LIMIT = positiveInteger(process.env.AUTO_DRAFT_LIMIT, 15)
const HTTP_TIMEOUT_MS = positiveInteger(process.env.DAILY_PIPELINE_HTTP_TIMEOUT_MS, 20 * 60_000)
const JOB_TIMEOUT_MS = positiveInteger(process.env.DAILY_PIPELINE_JOB_TIMEOUT_MS, 3 * 60 * 60_000)
const POLL_INTERVAL_MS = positiveInteger(process.env.DAILY_PIPELINE_POLL_INTERVAL_MS, 5_000)
const READINESS_TIMEOUT_MS = positiveInteger(process.env.DAILY_PIPELINE_READINESS_TIMEOUT_MS, 5 * 60_000)
const RUNNER_LEASE_SECONDS = Math.ceil((JOB_TIMEOUT_MS + 60 * 60_000) / 1000)
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434'
const supabaseUrl = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
const botToken = process.env.BOT_TOKEN
const chatIds = (process.env.ALLOWED_USERS ?? '').split(',').map((id) => id.trim()).filter(Boolean)

if (!supabaseUrl || !supabaseKey) {
  throw new Error('SUPABASE_URL(NEXT_PUBLIC_SUPABASE_URL) 및 SUPABASE_SERVICE_ROLE_KEY가 필요합니다.')
}
if (!botToken || chatIds.length === 0) {
  throw new Error('BOT_TOKEN 및 ALLOWED_USERS가 필요합니다.')
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false },
})

type RunRow = {
  manual_request_id?: string | null
  id: string
  run_date: string
  run_kind?: 'rss' | 'correspondent'
  status: string
  ingestion_run_id: string | null
  collect_result: Record<string, unknown> | null
  clear_result: Record<string, unknown> | null
  suggest_result: Record<string, unknown> | null
  selected_count: number
  completed_at: string | null
  runner_lock_token: string | null
  runner_lease_expires_at: string | null
}

type Suggestion = { id: string; topic?: string | null }
type ItemRow = { id: string; job_id: string | null; selection_order: number }

function positiveInteger(raw: string | undefined, fallback: number): number {
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function koreanDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
}

async function apiJson(path: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await requestWithExplicitTimeout(`${API_BASE_URL}${path}`, {
    method: init.method,
    headers: init.headers,
    body: typeof init.body === 'string' ? init.body : undefined,
    timeoutMs: HTTP_TIMEOUT_MS,
    label: `${init.method ?? 'GET'} ${path}`,
  })
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? JSON.parse(text) as Record<string, unknown> : {}
  } catch {
    throw new Error(`${path} 응답이 JSON이 아닙니다. HTTP ${response.status}: ${text.slice(0, 500)}`)
  }
  if (!response.ok) {
    throw new Error(`${path} HTTP ${response.status}: ${JSON.stringify(body).slice(0, 1000)}`)
  }
  return body
}

async function waitForUrl(label: string, url: string): Promise<void> {
  const deadline = Date.now() + READINESS_TIMEOUT_MS
  let lastError = '응답 없음'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  throw new DOMException(`${label} readiness timeout: ${lastError}`, 'TimeoutError')
}

async function waitForDependencies(): Promise<void> {
  await waitForUrl('Next API', `${API_BASE_URL}/api/articles?limit=1`)
  if (CORRESPONDENT_ENABLED) {
    const capabilities = await apiJson('/api/suggest-clusters?capabilities=daily-source-scope', { method: 'GET' })
    if (capabilities.strictDailySourceScope !== true) throw new Error('strict 출처 필터 API 배포가 필요합니다.')
  }
  await waitForUrl('Ollama', `${OLLAMA_BASE_URL}/api/tags`)
}

async function updateRun(runId: string, lockToken: string, values: Record<string, unknown>) {
  const { data, error } = await supabase.from('daily_pipeline_runs')
    .update({
      runner_lease_expires_at: new Date(Date.now() + RUNNER_LEASE_SECONDS * 1000).toISOString(),
      ...values, updated_at: new Date().toISOString(),
    })
    .eq('id', runId)
    .eq('runner_lock_token', lockToken)
    .select('id')
    .maybeSingle()
  if (error) throw error
  if (!data) throw new Error(`daily run lease를 잃었습니다: ${runId}`)
}

async function notify(text: string, replyMarkup?: Record<string, unknown>): Promise<void> {
  for (const chatId of chatIds) {
    await sendTelegramMessage(botToken!, chatId, text, replyMarkup)
  }
}

async function notifyRun(runId: string, mode: 'normal' | 'notify-only'): Promise<void> {
  const { data: run, error: runError } = await supabase.from('daily_pipeline_runs')
    .select('*')
    .eq('id', runId)
    .maybeSingle()
  if (runError) throw runError
  if (!run) throw new Error(`일일 실행을 찾을 수 없습니다: ${runId}`)

  const { data: items, error: itemsError } = await supabase.from('daily_pipeline_items')
    .select('status, article_id, article_title, selection_order, display_order')
    .eq('run_id', runId)
    .order('selection_order', { ascending: true })
  if (itemsError) throw itemsError

  const heading = (run.manual_request_id ? '🖐 수동 실행 · ' : '') +
    (run.run_kind === 'correspondent' ? '🌏 특파원 브리핑' : '📰 일일 초안 생성')
  const partialNote = run.collect_result?.partial ? '\n수집 중단 전 저장된 부분 자료로 생성했습니다.' : ''
  // No draft cards exist for zero selections or fully failed terminal batches.
  if ((run.selected_count === 0 || run.success_count === 0) &&
      run.completed_at && ['succeeded', 'failed'].includes(run.status) &&
      (items ?? []).length === run.selected_count &&
      (items ?? []).every((item) => item.status === 'failed') &&
      run.failure_count === run.selected_count) {
    await notify(`${heading} ${run.status}${partialNote}\n성공 0 / 실패 ${run.failure_count}\n품질을 통과한 초안이 없습니다.\n수집 오류: ${(run.collect_result as Record<string, unknown> | null)?.errors ?? 0}`)
    return
  }
  const prepared = prepareDailyNotification(
    run as NotificationRun,
    (items ?? []) as NotificationItem[],
  )
  const articleIds = prepared.succeeded.map((item) => item.article_id).filter((id): id is string => Boolean(id))
  const { data: articles, error: articleError } = await supabase.from('articles')
    .select('id, title, content, published, tags').in('id', articleIds)
  if (articleError) throw articleError
  const articleById = new Map((articles ?? []).map((article) => [article.id as string, article]))
  if (articleById.size !== articleIds.length) {
    throw new Error('성공 item의 기사 본문이 일부 누락되어 알림을 전송하지 않습니다.')
  }
  const clearResult = run.clear_result as Record<string, unknown> | null
  const collectResult = run.collect_result as Record<string, unknown> | null
  const failures = Array.isArray(collectResult?.failures)
    ? collectResult.failures as Record<string, unknown>[]
    : []
  const titles = prepared.succeeded
    .map((item) => `${item.display_order}. ${item.article_title ?? item.article_id}`)
    .join('\n')
  const rssFailures = failures.length
    ? failures.map((failure) => `- ${failure.source ?? '알 수 없는 소스'}: ${failure.error ?? '오류'}`).join('\n')
    : '없음'

  await notify(
    `${heading} ${run.status}${partialNote}\n성공 ${prepared.succeeded.length} / 실패 ${prepared.failed.length}\n정리: pending ${clearResult?.deleted ?? 0}개 삭제, raw article ${clearResult?.resetRawArticles ?? 0}개 초기화\n\n${titles}\n\n수집 실패 소스\n${rssFailures}\n수집 오류: ${collectResult?.errors ?? 0}`,
  )
  for (const item of prepared.succeeded) {
    const article = articleById.get(item.article_id!)!
    if (article.published) throw new Error(`${item.display_order}번 기사가 이미 게시되어 알림을 전송하지 않습니다.`)
    const message = buildArticleCardMessage({
      displayOrder: item.display_order,
      title: article.title ?? item.article_title ?? item.article_id,
      content: article.content,
      tags: article.tags,
    },
      `daily_publish:${run.id}:${item.display_order}`,
      `daily_delete:${run.id}:${item.display_order}`,
    )
    await notify(message.text, message.replyMarkup)
  }
  const label = mode === 'notify-only' ? '기존 실행 Telegram 알림 재전송 완료' : 'Telegram 완료 알림 전송 완료'
  console.log(`[daily-pipeline] ${label}: ${run.id} (${prepared.succeeded.length}개)`)
}

async function acquireRun(
  runDate: string,
  lockToken: string,
  allowTerminalRetry: boolean,
): Promise<RunRow | null> {
  const { data, error } = await supabase.rpc('acquire_daily_pipeline_run', {
    requested_run_date: runDate,
    requested_lock_token: lockToken,
    requested_lease_seconds: RUNNER_LEASE_SECONDS,
    allow_terminal_retry: allowTerminalRetry,
  })
  if (error) throw error
  return ((data ?? []) as RunRow[])[0] ?? null
}

async function enqueue(run: RunRow, suggestions: Suggestion[], lockToken: string): Promise<ItemRow[]> {
  await updateRun(run.id, lockToken, { status: 'enqueueing', selected_count: suggestions.length })
  const items: ItemRow[] = []
  for (const [index, suggestion] of suggestions.entries()) {
    const { data: item, error: itemError } = await supabase.from('daily_pipeline_items')
      .upsert({
        run_id: run.id,
        suggestion_id: suggestion.id,
        suggestion_title: suggestion.topic ?? null,
        selection_order: index + 1,
      }, { onConflict: 'run_id,suggestion_id' })
      .select('id, job_id, selection_order')
      .single()
    if (itemError) throw itemError

    let jobId = item.job_id as string | null
    if (!jobId) {
      try {
        const job = await apiJson('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            job_type: 'generate_from_suggestion',
            payload: { suggestionId: suggestion.id, dailyPipelineRunId: run.id },
            idempotency_key: `daily:${run.id}:suggestion:${suggestion.id}`,
          }),
        })
        if (typeof job.jobId !== 'string') throw new Error(`job 등록 응답에 jobId가 없습니다: ${suggestion.id}`)
        jobId = job.jobId
        const { error } = await supabase.from('daily_pipeline_items')
          .update({ job_id: jobId, status: 'queued', updated_at: new Date().toISOString() })
          .eq('id', item.id)
          .is('job_id', null)
        if (error) throw error
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await supabase.from('daily_pipeline_items').update({
          status: 'failed', error_message: message, updated_at: new Date().toISOString(),
        }).eq('id', item.id)
      }
    }
    items.push({ id: item.id as string, job_id: jobId, selection_order: item.selection_order as number })
  }
  return items
}

async function waitForJobs(run: RunRow, items: ItemRow[], lockToken: string) {
  await updateRun(run.id, lockToken, { status: 'waiting' })
  if (!hasQueuedJobs(items)) return
  const deadline = Date.now() + JOB_TIMEOUT_MS
  let renewedAt = Date.now()
  while (Date.now() < deadline) {
    if (Date.now() - renewedAt >= 60_000) {
      await updateRun(run.id, lockToken, {})
      renewedAt = Date.now()
    }
    const jobIds = items.map((item) => item.job_id).filter((id): id is string => Boolean(id))
    const { data, error } = await supabase.from('job_queue')
      .select('id, status, result, error_message')
      .in('id', jobIds)
    if (error) throw error
    const byId = new Map((data ?? []).map((job) => [job.id as string, aggregateJob(job)]))
    let terminal = items.filter((item) => !item.job_id).length
    for (const item of items) {
      if (!item.job_id) continue
      const job = byId.get(item.job_id)
      if (!job) continue
      if (job.status === 'processing') {
        const { error: itemError } = await supabase.from('daily_pipeline_items').update({ status: 'processing' }).eq('id', item.id)
        if (itemError) throw itemError
        continue
      }
      terminal++
      const { error: itemError } = await supabase.from('daily_pipeline_items').update({
        status: job.status,
        article_id: job.articleId,
        article_title: job.articleTitle,
        error_message: job.error,
        updated_at: new Date().toISOString(),
      }).eq('id', item.id)
      if (itemError) throw itemError
    }
    if (terminal === items.length) return
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new DOMException('기사 생성 job 집계 timeout', 'TimeoutError')
}

async function finish(
  run: RunRow,
  lockToken: string,
) {
  const { data, error } = await supabase.from('daily_pipeline_items')
    .select('id, status, selection_order, article_id, article_title, error_message')
    .eq('run_id', run.id)
    .order('selection_order', { ascending: true })
  if (error) throw error
  const succeeded = (data ?? []).filter((item) => item.status === 'done' && item.article_id)
  const failed = (data ?? []).filter((item) => item.status === 'failed' || !item.article_id)
  for (const [index, item] of succeeded.entries()) {
    const { error: displayError } = await supabase.from('daily_pipeline_items')
      .update({ display_order: index + 1 }).eq('id', item.id)
    if (displayError) throw displayError
  }
  const status = classifyRun(data?.length ?? 0, succeeded.length, failed.length)
  await updateRun(run.id, lockToken, {
    status,
    success_count: succeeded.length,
    failure_count: failed.length,
    completed_at: new Date().toISOString(),
    runner_lock_token: null,
    runner_lease_expires_at: null,
  })

  try {
    await notifyRun(run.id, 'normal')
    if (CORRESPONDENT_ENABLED) {
      const { error: notifiedError } = await supabase.from('daily_pipeline_runs')
        .update({ notification_completed_at: new Date().toISOString() }).eq('id', run.id)
      if (notifiedError) throw notifiedError
    }
    return true
  } catch (error) {
    const message = `notification 단계 실패: ${error instanceof Error ? error.message : String(error)}`
    console.error(`[daily-pipeline] ${message}`)
    const { error: saveError } = await supabase.from('daily_pipeline_runs')
      .update({ error_message: message }).eq('id', run.id)
    if (saveError) console.error('[daily-pipeline] notification 오류 저장 실패:', saveError)
    process.exitCode = 1
    return false
  }
}

async function followCorrespondent(parentId: string, resume = false): Promise<void> {
  if (!CORRESPONDENT_ENABLED) return
  await waitForDependencies()
  const lockToken = randomUUID()
  const { data, error } = await supabase.rpc(resume ? 'resume_daily_correspondent_collection' : 'acquire_daily_correspondent_run', {
    ...(resume ? { requested_run_id: parentId } : { requested_parent_id: parentId }),
    requested_lock_token: lockToken,
    requested_lease_seconds: RUNNER_LEASE_SECONDS,
  })
  if (error) throw error
  const run = (data as RunRow[] | null)?.[0]
  if (!run) {
    if (resume) throw new Error('특파원 수집 복구 조건 불충족 또는 다른 실행 진행 중')
    console.log('[daily-correspondent] 대기 또는 기존 실행 있음:', parentId)
    return
  }
  console.log(`[daily-correspondent] acquired run=${run.id} target=${parentId} resume=${resume} ingestion=${run.ingestion_run_id}`)
  await runCorrespondentStages({
    collect: async () => resume
      ? validateCorrespondentCollection(run.collect_result, run.ingestion_run_id!)
      : collectCorrespondent(run.ingestion_run_id!),
    saveCollection: async (result) => {
      await updateRun(run.id, lockToken, { collect_result: result, status: 'suggesting' })
    },
    suggest: async () => {
      const result = await apiJson('/api/suggest-clusters', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dailyPipelineRunId: run.id,
          strictScope: { origin: 'correspondent', ingestionRunId: run.ingestion_run_id },
        }),
      })
      if (result.error || !Array.isArray(result.suggestions)) throw new Error('특파원 Suggest 응답 오류')
      await updateRun(run.id, lockToken, { suggest_result: result })
      return result.suggestions as Suggestion[]
    },
    generate: async (suggestions) => {
      const items = await enqueue(run, suggestions, lockToken)
      await waitForJobs(run, items, lockToken)
    },
    finish: async () => { await finish(run, lockToken) },
    fail: async (stage, error) => {
      const message = `${stage} 단계 실패: ${formatErrorWithCause(error)}`
      await updateRun(run.id, lockToken, {
        status: 'failed', error_message: message, completed_at: new Date().toISOString(),
        runner_lock_token: null, runner_lease_expires_at: null,
      })
      await notify(`🌏 특파원 브리핑 실패\n${message}`)
      console.log(`[daily-correspondent] Telegram 실패 알림 API 전송 완료: ${run.id}`)
    },
  })
}

async function acquireManualRun(runId: string, runDate: string, lockToken: string): Promise<RunRow | null> {
  const deadline = Date.now() + READINESS_TIMEOUT_MS
  console.log(`[daily-manual] 요청 ID: ${runId} (예약분과 별도)`)
  do {
    const { data, error } = await supabase.rpc('acquire_manual_pipeline_run', {
      requested_run_id: runId, requested_run_date: runDate,
      requested_lock_token: lockToken, requested_lease_seconds: RUNNER_LEASE_SECONDS,
    })
    if (error) throw error
    if (data?.[0]) return data[0] as RunRow
    const { data: existing, error: readError } = await supabase.from('daily_pipeline_runs')
      .select('status').eq('id', runId).maybeSingle()
    if (readError) throw readError
    if (existing && ['succeeded', 'partial'].includes(existing.status)) return null
    console.log('[daily-manual] 다른 실행의 잠금/작업 종료를 기다립니다.')
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  } while (Date.now() < deadline)
  throw new Error(`다른 실행으로 수동 시작 대기 시간 초과. 같은 요청 ID로 재시도: --manual ${runId}`)
}

const reportedFailures = new Set<unknown>()

async function reapInterruptedCorrespondents(): Promise<void> {
  const { data: expired, error } = await supabase.rpc('expire_abandoned_correspondent_runs')
  if (error) throw error
  for (const row of expired ?? []) {
    console.log(`[daily-recovery] 특파원 중단 기록 정리: ${row.id} (${row.run_date})`)
  }
  // The notice is durable: a failed send is retried on the next invocation.
  const { data: notices, error: readError } = await supabase.from('daily_pipeline_runs')
    .select('id, run_date, error_message')
    .like('error_message', 'runner_interrupted:%')
    .is('interruption_notified_at', null)
  if (readError) throw readError
  for (const row of notices ?? []) {
    try {
      await notify(`⚠️ 중단된 특파원 실행 정리\n날짜: ${row.run_date}\nrun: ${row.id}\n${row.error_message}\n오늘 일일 파이프라인은 별도로 진행합니다.`)
      const { error: saveError } = await supabase.from('daily_pipeline_runs')
        .update({ interruption_notified_at: new Date().toISOString() })
        .eq('id', row.id).eq('error_message', row.error_message)
      if (saveError) throw saveError
      console.log(`[daily-recovery] Telegram 중단 복구 알림 전송 확인: ${row.id}`)
    } catch (noticeError) {
      console.error('[daily-recovery] 중단 복구 알림 실패; 다음 점검에서 재시도:', formatErrorWithCause(noticeError))
      process.exitCode = 1
    }
  }
}

async function main(allowTerminalRetry = false, runDate = koreanDate(), manualRequestId?: string) {
  const lockToken = randomUUID()
  let run: RunRow | null = null
  let failureStage: 'start' | 'clear' | 'collect' | 'suggest' | 'generation' | 'notification' = 'start'
  try {
    await waitForDependencies()
    run = manualRequestId
      ? await acquireManualRun(manualRequestId, runDate, lockToken)
      : await acquireRun(runDate, lockToken, allowTerminalRetry)
    if (!run) {
      let query = supabase.from('daily_pipeline_runs').select('status, runner_lease_expires_at')
      query = manualRequestId ? query.eq('id', manualRequestId)
        : query.eq('run_date', runDate).eq('run_kind', 'rss').is('manual_request_id', null)
      const { data: existing, error: readError } = await query.maybeSingle()
      if (readError) throw readError
      const reason = acquisitionMissReason(existing, allowTerminalRetry)
      if (reason === 'blocked') {
        throw new Error(`시작 차단: ${runDate} 실행 권한을 획득하지 못했습니다. 다른 실행/생성 job의 잠금을 점검해야 합니다. 다음 자동 점검에서 재시도합니다.`)
      }
      console.log(`[daily-pipeline] ${runDate}: ${reason === 'active' ? '동일 실행이 실제 진행 중' : '동일 실행의 종료 기록 존재'}`)
      return
    }

    failureStage = 'notification'
    await notify(`🚀 ${run.manual_request_id ? '수동' : '일일'} 파이프라인 시작\n날짜: ${run.run_date}\nrun: ${run.id}`).then(() => {
      console.log(`[daily-pipeline] Telegram 시작 알림 전송 확인: ${run!.id}`)
    }).catch(async (error) => {
      const message = `notification 단계 시작 알림 실패: ${error instanceof Error ? error.message : String(error)}`
      console.error(`[daily-pipeline] ${message}`)
      await updateRun(run!.id, lockToken, { error_message: message })
    })

    failureStage = 'clear'
    let clearResult = run.clear_result
    if (!clearResult) {
      clearResult = await apiJson('/api/suggest-clusters?status=pending', { method: 'DELETE' })
      if (clearResult.success !== true || clearResult.rawArticleResetError) {
        throw new Error(`pending 정리 실패: ${JSON.stringify(clearResult)}`)
      }
      await updateRun(run.id, lockToken, { clear_result: clearResult, status: 'collecting' })
    }

    const ingestionRunId = run.ingestion_run_id ?? randomUUID()
    if (!run.ingestion_run_id) {
      await updateRun(run.id, lockToken, { ingestion_run_id: ingestionRunId, status: 'collecting' })
    }

    failureStage = 'collect'
    let collectResult = run.collect_result
    if (!collectResult) {
      collectResult = await apiJson('/api/collect', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ingestionRunId }),
      })
      if (collectResult.success !== true) throw new Error(`collect 실패: ${JSON.stringify(collectResult)}`)
      await updateRun(run.id, lockToken, { collect_result: collectResult, status: 'suggesting' })
    }

    failureStage = 'suggest'
    let suggestResult = run.suggest_result
    if (!suggestResult) {
      suggestResult = await apiJson('/api/suggest-clusters', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preferredIngestionRunId: ingestionRunId,
          ...(CORRESPONDENT_ENABLED ? { strictScope: { origin: 'rss', ingestionRunId } } : {}),
          dailyPipelineRunId: run.id,
        }),
      })
      if (suggestResult.error || !Array.isArray(suggestResult.suggestions)) {
        throw new Error(`Suggest 1 실패: ${JSON.stringify(suggestResult)}`)
      }
      await updateRun(run.id, lockToken, { suggest_result: suggestResult, status: 'enqueueing' })
    }

    failureStage = 'generation'
    const suggestions = (suggestResult.suggestions as Suggestion[]).slice(0, AUTO_DRAFT_LIMIT)
    const { data: existingItems, error: itemsError } = await supabase.from('daily_pipeline_items')
      .select('id, job_id, selection_order').eq('run_id', run.id).order('selection_order')
    if (itemsError) throw itemsError
    let items = existingItems && existingItems.length === suggestions.length
      ? existingItems as ItemRow[]
      : await enqueue(run, suggestions, lockToken)
    if (items.some((item) => !item.job_id)) {
      items = await enqueue(run, suggestions, lockToken)
    }
    await waitForJobs(run, items, lockToken)
    failureStage = 'notification'
    const notified = await finish(run, lockToken)
    if (notified) await followCorrespondent(run.id).catch((error) => {
      console.error('[daily-correspondent] 후속 실행 실패:', formatErrorWithCause(error))
      process.exitCode = 1
    })
  } catch (error) {
    const detail = formatErrorWithCause(error)
    const message = `${failureStage} 단계 실패: ${detail}`
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    if (run) {
      await updateRun(run.id, lockToken, {
        status: timedOut ? 'timed_out' : 'failed',
        error_message: message,
        completed_at: new Date().toISOString(),
        runner_lock_token: null,
        runner_lease_expires_at: null,
      }).catch((updateError) => console.error('[daily-pipeline] 실패 상태 저장 오류:', updateError))
    }
    reportedFailures.add(error)
    await notify(`❌ 일일 파이프라인 실패\n단계: ${failureStage}\n${detail}`).catch((notifyError) => {
      console.error('[daily-pipeline] Telegram 실패 알림 오류:', notifyError)
    })
    throw error
  }
}

async function recoverPending(dryRun: boolean): Promise<void> {
  const now = new Date()
  const since = recoveryDate(new Date(now.getTime() - 7 * 24 * 60 * 60_000))
  const startDate = process.env.DAILY_PIPELINE_RECOVERY_FROM_DATE ?? since
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
      !Number.isFinite(Date.parse(startDate)) ||
      new Date(startDate).toISOString().slice(0, 10) !== startDate) {
    throw new Error('DAILY_PIPELINE_RECOVERY_FROM_DATE는 유효한 YYYY-MM-DD여야 합니다.')
  }
  const { data, error } = await supabase.from('daily_pipeline_runs')
    .select('*')
    .gte('run_date', startDate > since ? startDate : since)
    .order('run_date', { ascending: true })
  if (error) throw error
  // Correspondent interruptions are recorded for operator review, never replayed as RSS.
  const runs = ((data ?? []) as (RecoveryRun & { run_kind?: string; manual_request_id?: string | null })[])
    .filter((run) => !run.run_kind || run.run_kind === 'rss')
  const candidate = runs.find((run) => canRecoverRun(run, now))
  if (candidate) {
    console.log(`[daily-recovery] ${dryRun ? 'dry-run ' : ''}재개 대상: ${candidate.id} (${candidate.run_date}, ${candidate.status})`)
    // The RPC rechecks ownership atomically; the scan does not grant a lease.
    if (!dryRun) await main(true, candidate.run_date, candidate.manual_request_id ?? undefined)
    return
  }
  if (CORRESPONDENT_ENABLED && !dryRun) {
    // Only already-notified parents can be acquired; unique parent prevents replay.
    for (const run of runs) {
      if (['succeeded', 'partial', 'failed'].includes(run.status)) await followCorrespondent(run.id)
    }
  }
  if (shouldCatchUpToday(runs.filter((run) => !run.manual_request_id), now)) {
    console.log(`[daily-recovery] ${dryRun ? 'dry-run ' : ''}오늘 누락 실행 보충: ${recoveryDate(now)}`)
    if (!dryRun) await main(false, recoveryDate(now))
    return
  }
  console.log('[daily-recovery] 복구할 미완료 실행 없음 (완료 또는 유효 lease는 건너뜀)')
}

async function resumeRun(requestedRunId: string): Promise<void> {
  const lockToken = randomUUID()
  let run: RunRow | null = null

  const { data: candidate, error: candidateError } = await supabase.from('daily_pipeline_runs')
    .select('*')
    .eq('id', requestedRunId)
    .maybeSingle()
  if (candidateError) throw candidateError
  if (!candidate) throw new Error(`resume할 daily run을 찾을 수 없습니다: ${requestedRunId}`)
  if (candidate.run_kind === 'correspondent') throw new Error('특파원 중단 실행은 수동 점검이 필요합니다.')
  assertResumeCandidate(candidate as ResumeCandidate, requestedRunId)

  try {
    const acquiredRun = candidate.manual_request_id
      ? await acquireManualRun(candidate.id as string, candidate.run_date as string, lockToken)
      : await acquireRun(candidate.run_date as string, lockToken, false)
    if (!acquiredRun) {
      throw new Error(`daily run lease를 acquire하지 못했습니다: ${requestedRunId}`)
    }
    if (acquiredRun.id !== requestedRunId) {
      throw new Error(`resume acquire run ID 불일치: requested=${requestedRunId} acquired=${acquiredRun.id}`)
    }
    run = acquiredRun

    const { data: existingItems, error: itemsError } = await supabase.from('daily_pipeline_items')
      .select('id, job_id, selection_order')
      .eq('run_id', run.id)
      .order('selection_order', { ascending: true })
    if (itemsError) throw itemsError
    if (!existingItems || existingItems.length !== candidate.selected_count) {
      throw new Error(
        `기존 daily item 수가 selected_count와 다릅니다: expected=${candidate.selected_count} actual=${existingItems?.length ?? 0}`,
      )
    }
    if (existingItems.some((item) => !item.job_id)) {
      throw new Error(`job ID가 없는 기존 daily item이 있습니다: ${requestedRunId}`)
    }

    const items = existingItems as ItemRow[]
    console.log(`[daily-pipeline] 기존 run 집계 재개: ${run.id} (${run.run_date}, ${items.length}개 job)`)
    await waitForJobs(run, items, lockToken)
    const notified = await finish(run, lockToken)
    if (notified) await followCorrespondent(run.id).catch((error) => {
      console.error('[daily-correspondent] 후속 실행 실패:', formatErrorWithCause(error))
      process.exitCode = 1
    })
  } catch (error) {
    const message = formatErrorWithCause(error)
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    if (run) {
      await updateRun(run.id, lockToken, {
        status: timedOut ? 'timed_out' : 'failed',
        error_message: message,
        completed_at: new Date().toISOString(),
        runner_lock_token: null,
        runner_lease_expires_at: null,
      }).catch((updateError) => console.error('[daily-pipeline] resume 실패 상태 저장 오류:', updateError))
    }
    await notify(`❌ 일일 파이프라인 집계 재개 실패\n${message}`).catch((notifyError) => {
      console.error('[daily-pipeline] Telegram resume 실패 알림 오류:', notifyError)
    })
    throw error
  }
}

async function entrypoint(): Promise<void> {
  const mode = parseDailyPipelineMode(process.argv.slice(2))
  if (mode.kind !== 'notify-only' && !(mode.kind === 'recover-pending' && mode.dryRun)) {
    await reapInterruptedCorrespondents()
  }
  if (mode.kind === 'manual') {
    await main(false, koreanDate(), mode.runId ?? randomUUID())
    return
  }
  if (mode.kind === 'recover-pending') {
    await recoverPending(mode.dryRun)
    return
  }
  if (mode.kind === 'resume-correspondent') {
    if (!CORRESPONDENT_ENABLED) throw new Error('DAILY_CORRESPONDENT_ENABLED=true가 필요합니다.')
    await followCorrespondent(mode.runId, true)
    return
  }
  if (mode.kind === 'follow-correspondent') {
    if (!CORRESPONDENT_ENABLED) throw new Error('DAILY_CORRESPONDENT_ENABLED=true가 필요합니다.')
    // The DB requires an independently verified notification marker; this mode never fabricates one.
    await followCorrespondent(mode.runId)
    return
  }
  if (mode.kind === 'notify-only') {
    await notifyRun(mode.runId, 'notify-only')
    return
  }
  if (mode.kind === 'resume-run') {
    await resumeRun(mode.runId)
    return
  }
  await main(mode.retryFailed)
}

void entrypoint().catch(async (error) => {
  console.error('[daily-pipeline] 실행 실패:', formatErrorWithCause(error))
  if (!reportedFailures.has(error)) {
    await notify(`❌ 일일 파이프라인 실행/복구 실패\n${formatErrorWithCause(error)}`).catch((notifyError) => {
      console.error('[daily-pipeline] 최종 오류 알림 실패:', formatErrorWithCause(notifyError))
    })
  }
  process.exitCode = 1
})
