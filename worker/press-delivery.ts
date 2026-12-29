import { supabaseAdmin as supabase } from '../lib/supabase-admin'
import { PRESS_BUCKET, type PressMetadata } from '../lib/press-release'
import { sendTelegramMessage } from '../lib/telegram'
import { collectThreadMaterials } from './press-materials'
import { createGmailClient, gmailAccessToken, PRESS_DONE_LABEL, PRESS_LABEL, PRESS_MAILBOX } from './gmail-press'

const ledger = 'press_message_delivery'
type Delivery = {
  source_id: string | null; article_id: string | null; telegram_sent: Record<string, string>
  telegram_completed_at: string | null; labels_done_at: string | null
}

async function record(id: string, fields: Partial<Delivery> & { last_error?: string | null }) {
  const { data, error } = await supabase.from(ledger).update({ ...fields, updated_at: new Date().toISOString() })
    .eq('message_id', id).select('message_id').single()
  if (error || !data) throw new Error('배달 기록 저장 실패')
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
  const recipients = [...new Set((process.env.ALLOWED_USERS ?? '').split(',').map(id => id.trim()).filter(Boolean))]
  if (!token || !recipients.length || recipients.some(id => !/^\d+$/.test(id))) throw new Error('편집인 개인 Telegram 수신자 설정이 필요합니다.')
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
      const { data: article, error: articleError } = await supabase.from('articles').select('id,published').eq('id', articleId).maybeSingle()
      if (articleError || !article || article.published) throw new Error('검토할 비공개 초안이 없습니다.')
      if (delivery.article_id !== articleId) await record(id, { article_id: articleId, last_error: null })
      if (!(await gmail.messageLabels(id)).labelIds?.includes(ready.id)) continue
      for (const chat of recipients) {
        const receipts = delivery.telegram_sent
        if (receipts[chat] === 'sending') throw new Error('Telegram 전송 결과 불명: 편집인 수신 확인 필요')
        if (receipts[chat]) continue
        receipts[chat] = 'sending'
        await record(id, { telegram_sent: receipts })
        try {
          await sendTelegramMessage(token, chat, '📩 보도자료 초안 · 비공개 검토', {
            inline_keyboard: [[{ text: '보도자료 검토', callback_data: 'prrev:' + articleId }]],
          })
        } catch (error) {
          // A definite refusal may be retried. An uncertain transport outcome needs manual reconciliation.
          if (error instanceof Error && /Telegram sendMessage 실패 \(HTTP 4\d\d\)/.test(error.message)) {
            delete receipts[chat]
            await record(id, { telegram_sent: receipts })
          }
          throw new Error('Telegram 검토 카드 전송 실패')
        }
        receipts[chat] = new Date().toISOString()
        await record(id, { telegram_sent: receipts })
      }
      await record(id, { telegram_completed_at: new Date().toISOString() })
      await finishLabels(id)
      completed++
    } catch (error) {
      failures++
      const message = error instanceof Error ? error.message : '알 수 없는 실패'
      console.error('[press] 메시지 처리 실패:', id, message)
      if (tracked) await record(id, { last_error: message }).catch(() => console.error('[press] 실패 기록 저장 실패:', id))
    }
  }
  console.log('[press] READY:', messages.length, 'DONE:', completed, '기존 기록 유지:', legacy, '초안 대기:', waiting, '실패:', failures)
  return { threads: messages.length, failures }
}
