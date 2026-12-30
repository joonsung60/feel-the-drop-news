import { supabaseAdmin as supabase } from '../lib/supabase-admin'
import { PRESS_BUCKET, type PressMetadata } from '../lib/press-release'
import { sendTelegramMessageWithReceipt, TelegramDeliveryError } from '../lib/telegram'
import { collectThreadMaterials } from './press-materials'
import { createGmailClient, gmailAccessToken, PRESS_DONE_LABEL, PRESS_LABEL, PRESS_MAILBOX } from './gmail-press'
import { writePressAlert, type PressAlertKind } from './press-alerts'

const ledger = 'press_message_delivery'
type Delivery = {
  source_id: string | null; article_id: string | null; telegram_sent: Record<string, string>
  telegram_completed_at: string | null; labels_done_at: string | null; last_error?: string | null
}

class PressDeliveryChanged extends Error {}

async function record(id: string, fields: Partial<Delivery> & { last_error?: string | null }) {
  const { data, error } = await supabase.from(ledger).update({ ...fields, updated_at: new Date().toISOString() })
    .eq('message_id', id).select('message_id').single()
  if (error || !data) throw new Error('배달 기록 저장 실패')
}

async function compareDelivery(id: string, expected: Record<string, string>, fields: Partial<Delivery> & { last_error?: string | null }) {
  const { data, error } = await supabase.from(ledger).update({ ...fields, updated_at: new Date().toISOString() })
    .eq('message_id', id).eq('telegram_sent', JSON.stringify(expected)).is('telegram_completed_at', null)
    .select('message_id').maybeSingle()
  if (error) throw new Error('Telegram 처리 상태 저장 실패')
  if (!data) throw new PressDeliveryChanged('Telegram 처리 상태가 바뀌었습니다. 다음 실행에서 다시 확인합니다.')
}

function configuredRecipients() {
  const recipients = [...new Set((process.env.ALLOWED_USERS ?? '').split(',').map(id => id.trim()).filter(Boolean))]
  if (!recipients.length || recipients.some(id => !/^\d+$/.test(id))) throw new Error('편집인 개인 Telegram 수신자 설정이 필요합니다.')
  return recipients
}

function receiptState(value?: string) {
  if (!value) return 'pending'
  if (/^api:\d+:/.test(value) || value.startsWith('confirmed:') || /^\d{4}-\d\d-\d\dT/.test(value)) return 'delivered'
  return 'unknown'
}

function transportDetail(error: unknown) {
  if (error instanceof TelegramDeliveryError) return error.message
  if (error instanceof Error && error.message.startsWith('Telegram sendMessage timeout')) return 'API 응답 대기시간 초과'
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^[A-Z_0-9]{2,32}$/.test(code) ? '연결 오류 ' + code : 'API 응답 미확인'
}

export async function managePressTelegram(id: string, action: 'status' | 'received' | 'not-received', recipient?: number) {
  const recipients = configuredRecipients()
  const { data, error } = await supabase.from(ledger).select('*').eq('message_id', id).maybeSingle()
  if (error || !data) throw new Error('해당 메일의 배달 기록이 없습니다.')
  const delivery = data as Delivery
  if (action === 'status') {
    console.log(JSON.stringify({ messageId: id, articleId: delivery.article_id,
      recipients: recipients.map((chat, index) => ({ recipient: index + 1, state: receiptState(delivery.telegram_sent[chat]) })),
      telegramCompleted: Boolean(delivery.telegram_completed_at), labelsCompleted: Boolean(delivery.labels_done_at), lastError: data.last_error }))
    return
  }
  const chat = recipient && recipients[recipient - 1]
  if (!chat || !delivery.article_id || delivery.telegram_completed_at || delivery.labels_done_at) throw new Error('복구 대상 수신자 또는 상태가 올바르지 않습니다.')
  const previous = delivery.telegram_sent[chat]
  if (receiptState(previous) !== 'unknown') throw new Error('전송 결과 불명 상태에서만 편집인 확인을 기록할 수 있습니다.')
  if (previous.startsWith('sending:') && Date.now() - Date.parse(previous.slice(8)) < 120_000) throw new Error('전송 시도 2분 후 다시 확인하세요.')
  const receipts = { ...delivery.telegram_sent }
  if (action === 'received') receipts[chat] = 'confirmed:' + new Date().toISOString()
  else delete receipts[chat]
  await compareDelivery(id, delivery.telegram_sent, { telegram_sent: receipts,
    last_error: action === 'received' ? '편집인 수신 확인 기록' : '편집인 미수신 확인 기록 · 다음 수집에서 재시도' })
  console.log('[press] 편집인 확인 기록:', id, '수신자', recipient, action)
}

export async function runPressDelivery(requestedId: string | undefined, enqueue: (id: string) => Promise<void>) {
  const gmail = createGmailClient(await gmailAccessToken(fetch, true))
  const labels = await gmail.labels()
  const ready = labels.find(label => label.name === PRESS_LABEL)
  if (!ready) throw new Error('Gmail PR/READY 라벨이 없습니다.')
  const done = labels.find(label => label.name === PRESS_DONE_LABEL) ?? await gmail.createDoneLabel()
  const messages = await gmail.readyMessages(ready.id, requestedId)
  async function finishLabels(id: string) {
    const { labelIds } = await gmail.messageLabels(id)
    if (labelIds?.includes(ready!.id)) await gmail.markDone(id, ready!.id, done.id)
    else if (!labelIds?.includes(done.id)) throw new Error('READY가 해제되어 라벨을 변경하지 않았습니다.')
    await record(id, { labels_done_at: new Date().toISOString(), last_error: null })
  }
  const token = process.env.BOT_TOKEN
  const recipients = configuredRecipients()
  if (!token) throw new Error('Telegram Bot 토큰 설정이 필요합니다.')
  let failures = 0
  let completed = 0
  let legacy = 0
  let waiting = 0
  if (!requestedId) {
    const { data, error } = await supabase.from(ledger).select('message_id').not('telegram_completed_at', 'is', null).is('labels_done_at', null)
    if (error) throw new Error('보도자료 라벨 완료 상태 조회 실패')
    const readyIds = new Set(messages.map(message => message.id))
    for (const { message_id: id } of data ?? []) {
      if (readyIds.has(id)) continue
      try {
        const state = await gmail.messageLabels(id)
        if (state.labelIds?.includes(done.id) && !state.labelIds.includes(ready.id)) {
          await record(id, { labels_done_at: new Date().toISOString(), last_error: null })
          completed++
        }
      } catch {
        failures++
        console.error('[press] 이전 라벨 변경 결과 확인 실패:', id)
      }
    }
  }
  for (const { id, threadId } of messages) {
    let tracked = false
    try {
      const { data: existingDelivery, error: deliveryError } = await supabase.from(ledger).select('*').eq('message_id', id).maybeSingle()
      if (deliveryError) throw new Error('배달 기록 조회 실패')
      let delivery = existingDelivery as Delivery | null
      tracked = Boolean(delivery)
      if (delivery?.telegram_completed_at) {
        await finishLabels(id)
        completed++
        continue
      }
      const externalKey = 'gmail:press:' + PRESS_MAILBOX + ':' + threadId
      const { data: existing, error: sourceError } = await supabase.from('text_sources')
        .select('id,status,generated_article_id,raw_text,press_metadata').eq('external_key', externalKey).maybeSingle()
      if (sourceError) throw new Error('보도자료 접수 조회 실패')
      const previous = existing?.press_metadata as PressMetadata | null
      const collected = Boolean(previous?.messageIds.includes(id) && !previous.errors?.length)
      if (!delivery && previous?.messageIds.includes(id)) { legacy++; continue }
      if (!delivery) {
        const { data, error } = await supabase.from(ledger).insert({ message_id: id, thread_id: threadId }).select('*').single()
        if (error || !data) throw new Error('신규 메일 접수 기록 실패')
        delivery = data as Delivery
        tracked = true
      }
      let sourceId = delivery.source_id ?? (collected ? existing?.id : null)
      if (!sourceId) {
        const message = await gmail.message(id)
        if (message.id !== id || !message.labelIds?.includes(ready.id)) continue
        const { rawText, metadata, errors } = await collectThreadMaterials({ id: threadId, messages: [message] }, {
          attachment: gmail.attachment,
          store: async (asset, bytes) => {
            if (previous?.assets.some(item => item.id === asset.id)) return
            const { error } = await supabase.storage.from(PRESS_BUCKET).upload(asset.path, bytes, { contentType: asset.mime, upsert: true, cacheControl: '0' })
            if (error) throw new Error('비공개 자료 저장 실패')
          },
        }, PRESS_MAILBOX)
        if (errors.length) throw new Error('자료 처리 실패 (' + errors.length + '건)')
        metadata.errors = []
        if (existing && previous) {
          const mergedText = [existing.raw_text, rawText].filter(Boolean).join('\n\n')
          if (mergedText.length > 30_000) throw new Error('누적 자료 텍스트 크기 제한 초과')
          metadata.messageIds = [...new Set([...previous.messageIds, id])]
          metadata.assets = [...new Map([...metadata.assets, ...previous.assets].map(asset => [asset.id, asset])).values()]
          metadata.links = [...new Set([...previous.links, ...metadata.links])]
          metadata.provider = previous.provider || metadata.provider
          metadata.receivedAt = previous.receivedAt ?? metadata.receivedAt
          if (!metadata.embargoHint) {
            metadata.embargoHint = previous.embargoHint
            metadata.embargoKnown = previous.embargoKnown
            metadata.embargoUntil = previous.embargoUntil
          }
          const { error } = await supabase.rpc('refresh_press_source', { source_id: existing.id, source_text: mergedText, metadata })
          if (error) throw new Error('기존 초안의 추가 자료 저장 실패')
          sourceId = existing.id
        } else {
          const { data, error } = await supabase.from('text_sources').insert({ raw_text: rawText, source_memo: 'Gmail 보도자료',
            external_key: externalKey, mode: 'article', status: 'pending', press_metadata: metadata }).select('id').single()
          if (error || !data) throw new Error('보도자료 접수 저장 실패')
          sourceId = data.id
        }
      }
      if (!sourceId) throw new Error('보도자료 접수 ID가 없습니다.')
      if (delivery.source_id !== sourceId) await record(id, { source_id: sourceId, last_error: null })
      if (existing?.status !== 'generated') {
        await enqueue(sourceId)
        waiting++
        continue
      }
      const articleId = existing.generated_article_id
      if (!articleId) throw new Error('기존 초안이 삭제되어 자동 검토 요청을 진행할 수 없습니다.')
      const { data: article, error: articleError } = await supabase.from('articles').select('id,published,title').eq('id', articleId).maybeSingle()
      if (articleError || !article || article.published) throw new Error('검토할 비공개 초안이 없습니다.')
      if (delivery.article_id !== articleId) await record(id, { article_id: articleId, last_error: null })
      if (!(await gmail.messageLabels(id)).labelIds?.includes(ready.id)) continue
      let receipts = delivery.telegram_sent
      let issue: PressAlertKind | undefined
      let issueDetail: string | undefined
      async function alert(kind: PressAlertKind, index: number, attempt?: string, detail?: string) {
        if (!issue || kind === 'telegram-unknown') {
          if (issue !== kind) issueDetail = undefined
          issue = kind
          issueDetail = detail ?? issueDetail
        }
        await writePressAlert(kind, id, articleId, index + 1, attempt, article?.title ?? '').catch(() => console.error('[press] 로컬 장애 알림 기록 실패:', id))
      }
      for (const [index, chat] of recipients.entries()) {
        const state = receiptState(receipts[chat])
        if (state === 'delivered') continue
        if (state === 'unknown') { await alert('telegram-unknown', index, receipts[chat]); continue }
        const attempt = 'sending:' + new Date().toISOString()
        const claimed = { ...receipts, [chat]: attempt }
        await compareDelivery(id, receipts, { telegram_sent: claimed })
        receipts = claimed
        let messageId: number
        try {
          messageId = await sendTelegramMessageWithReceipt(token, chat, '📩 보도자료 초안 · 비공개 검토', {
            inline_keyboard: [[{ text: '보도자료 검토', callback_data: 'prrev:' + articleId }]],
          })
        } catch (error) {
          if (error instanceof TelegramDeliveryError && error.rejected) {
            await alert('telegram-rejected', index, undefined, transportDetail(error))
            const retry = { ...receipts }
            delete retry[chat]
            await compareDelivery(id, receipts, { telegram_sent: retry })
            receipts = retry
          } else {
            await alert('telegram-unknown', index, attempt, transportDetail(error))
          }
          continue
        }
        const delivered = { ...receipts, [chat]: `api:${messageId}:${new Date().toISOString()}` }
        try { await compareDelivery(id, receipts, { telegram_sent: delivered }) }
        catch (error) {
          if (!(error instanceof PressDeliveryChanged)) await alert('telegram-unknown', index, attempt, '전송 확인 기록 저장 실패')
          throw error
        }
        receipts = delivered
      }
      if (issue) {
        const summary = issue === 'telegram-unknown'
          ? 'Telegram 전송 결과 불명: 편집인 수신 확인 필요' : 'Telegram API 전송 거절: 다음 수집에서 재시도'
        const persisted = delivery.last_error?.startsWith(summary) ? delivery.last_error : summary
        throw new Error(issueDetail ? `${summary} (${issueDetail})` : persisted)
      }
      await compareDelivery(id, receipts, { telegram_completed_at: new Date().toISOString() })
      await finishLabels(id)
      completed++
    } catch (error) {
      if (error instanceof PressDeliveryChanged) { waiting++; continue }
      failures++
      const message = error instanceof Error ? error.message : '알 수 없는 실패'
      console.error('[press] 메시지 처리 실패:', id, message)
      if (tracked) await record(id, { last_error: message }).catch(() => console.error('[press] 실패 기록 저장 실패:', id))
    }
  }
  console.log('[press] READY:', messages.length, 'DONE:', completed, '기존 기록 유지:', legacy, '초안 대기:', waiting, '실패:', failures)
  return { threads: messages.length, failures }
}
