import './bootstrap'
import { supabaseAdmin as supabase } from '../lib/supabase-admin'
import { PRESS_BUCKET, type PressMetadata } from '../lib/press-release'
import { notifyConfiguredTelegramUsers } from '../lib/telegram'
import { collectThreadMaterials } from './press-materials'
import { createGmailClient, gmailAccessToken, PRESS_MAILBOX } from './gmail-press'

async function notify(text: string) {
  try { await notifyConfiguredTelegramUsers(text) }
  catch { console.error('[press] Telegram 알림 실패') }
}

async function enqueue(id: string, retry: boolean, pressDeliveryManaged = false) {
  const { data: active, error: activeError } = await supabase.from('daily_pipeline_runs').select('id')
    .in('status', ['collecting', 'clearing', 'suggesting', 'enqueueing', 'waiting'])
    .gt('runner_lease_expires_at', new Date().toISOString()).limit(1)
  if (activeError) throw new Error('Daily Pipeline 상태 조회 실패')
  if (active?.length) return
  const key = 'press:' + id
  const payload = { textSourceId: id, ...(pressDeliveryManaged ? { pressDeliveryManaged } : {}) }
  const { error } = await supabase.from('job_queue').insert({
    job_type: 'generate_from_text_source', payload, idempotency_key: key, status: 'pending',
  })
  if (!error) return
  if (error.code !== '23505') throw new Error('보도자료 job 등록 실패')
  if (retry) {
    const { error: retryError } = await supabase.from('job_queue')
      .update({ status: 'pending', payload, error_message: null, result: null, updated_at: new Date().toISOString() })
      .eq('idempotency_key', key).eq('status', 'failed')
    if (retryError) throw new Error('보도자료 job 재등록 실패')
  }
}

export async function runPressIngestion() {
  const retry = process.argv.includes('--retry-failed')
  const messageIndex = process.argv.indexOf('--message-id')
  const requestedMessageId = messageIndex === -1 ? undefined : process.argv[messageIndex + 1]
  if (messageIndex !== -1 && (!requestedMessageId || !/^[a-zA-Z0-9_-]+$/.test(requestedMessageId))) throw new Error('유효한 Gmail 메시지 ID가 필요합니다.')
  if (process.argv.includes('--deliver')) {
    const { runPressDelivery } = await import('./press-delivery')
    return runPressDelivery(requestedMessageId, id => enqueue(id, true, true))
  }
  const gmail = createGmailClient(await gmailAccessToken())
  let failures = 0
  const threads = await gmail.readyThreads(() => { failures++ }, requestedMessageId)
  if (failures) await notify('⚠️ Gmail 보도자료 대화 일부 조회 실패 (' + failures + '건). 다음 수집에서 다시 시도합니다.')
  for (const thread of threads) {
    try {
      const externalKey = 'gmail:press:' + PRESS_MAILBOX + ':' + thread.id
      const { data: existing, error: fetchError } = await supabase.from('text_sources')
        .select('id,status,generated_article_id,press_metadata').eq('external_key', externalKey).maybeSingle()
      if (fetchError) throw new Error('접수 기록 조회 실패')
      const previous = existing?.press_metadata as PressMetadata | null
      const changed = !previous || thread.messages.some(message => !previous.messageIds.includes(message.id))
      if (existing && !changed && !previous?.errors?.length) {
        if (existing.status !== 'generated') await enqueue(existing.id, retry)
        continue
      }
      const { rawText, metadata, errors } = await collectThreadMaterials(thread, {
        attachment: gmail.attachment,
        store: async (asset, bytes) => {
          const { error } = await supabase.storage.from(PRESS_BUCKET).upload(asset.path, bytes, {
            contentType: asset.mime, upsert: true, cacheControl: '0',
          })
          if (error) throw new Error('비공개 자료 저장 실패')
        },
      }, PRESS_MAILBOX)
      metadata.errors = errors
      const fields = { raw_text: rawText, source_memo: 'Gmail 보도자료', source_url: null,
        press_metadata: metadata, external_key: externalKey, mode: 'article' }
      let id: string
      if (existing) {
        id = existing.id
        // New material never replaces an editor's article. Invalidate the review of an unpublished draft.
        const { error } = await supabase.rpc('refresh_press_source', { source_id: id, source_text: rawText, metadata })
        if (error) throw new Error('추가 자료 갱신 실패')
        if (existing.generated_article_id && changed) {
          await notify('📩 보도자료 추가 자료 도착 · 기존 원고 유지, 엠바고 및 사용 범위 재확인 필요 (' + id + ')')
        }
      } else {
        const { data, error } = await supabase.from('text_sources').insert({ ...fields, status: 'pending' }).select('id').single()
        if (error?.code === '23505') continue
        if (error || !data) throw new Error('접수 기록 저장 실패')
        id = data.id
      }
      if (errors.length) {
        failures++
        if (changed || retry || JSON.stringify(previous?.errors) !== JSON.stringify(errors)) {
          await notify('⚠️ 보도자료 ' + id + ' 자료 처리 실패 (' + errors.length + '건). 관리자에서 원본 확인 필요.')
        }
        continue
      }
      if (existing?.status !== 'generated') await enqueue(id, retry)
    } catch (error) {
      failures++
      console.error('[press] 대화 처리 실패:', error instanceof Error ? error.message : '알 수 없는 오류')
      await notify('⚠️ 보도자료 수집 또는 처리 실패. 로컬 수집 기록을 확인하세요.')
    }
  }
  console.log('[press] 대상 대화:', threads.length, '실패:', failures)
  return { threads: threads.length, failures }
}

if (require.main === module) {
  runPressIngestion().then(result => {
    if (result.failures) process.exitCode = 1
  }).catch(async error => {
    console.error('[press] Gmail 인증, 라벨 또는 수집 실패:', error instanceof Error ? error.message : '알 수 없는 오류')
    await notify('⚠️ 보도자료 Gmail 수집 실패. OAuth 및 PR/READY 라벨 확인 필요.')
    process.exitCode = 1
  })
}
