import type { GmailThread } from './press-materials'
import { config } from 'dotenv'
import { join } from 'node:path'

const GMAIL_ROOT = 'https://gmail.googleapis.com/gmail/v1/users/me'
export const PRESS_LABEL = 'PR/READY'
export const PRESS_DONE_LABEL = 'PR/DONE'
export const PRESS_MAILBOX = 'feelthedrop.official@gmail.com'

type Fetcher = typeof fetch

async function boundedJson<T>(response: Response, maxBytes = 40 * 1024 * 1024): Promise<T> {
  if (!response.ok) throw new Error('Gmail API HTTP ' + response.status)
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Gmail 응답 없음')
  const chunks: Buffer[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) { await reader.cancel(); throw new Error('Gmail 응답 크기 제한 초과') }
    chunks.push(Buffer.from(value))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
}

export async function gmailAccessToken(fetcher: Fetcher = fetch, modify = false): Promise<string> {
  config({ path: join(__dirname, '.env.press-oauth'), quiet: true })
  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET } = process.env
  const GMAIL_REFRESH_TOKEN = modify ? config({ path: join(__dirname, '.env.press-modify-oauth'), quiet: true }).parsed?.GMAIL_REFRESH_TOKEN : process.env.GMAIL_REFRESH_TOKEN
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REFRESH_TOKEN) throw new Error('GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN 설정이 필요합니다.')
  const result = await boundedJson<{ access_token?: string; scope?: string }>(await fetcher('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ client_id: GMAIL_CLIENT_ID, client_secret: GMAIL_CLIENT_SECRET,
      refresh_token: GMAIL_REFRESH_TOKEN, grant_type: 'refresh_token' }),
  }), 64 * 1024)
  if (!result.access_token) throw new Error('Gmail access token을 받지 못했습니다.')
  if (modify && !result.scope?.split(' ').includes('https://www.googleapis.com/auth/gmail.modify')) throw new Error('Gmail modify 재동의가 필요합니다.')
  return result.access_token
}

export function createGmailClient(token: string, fetcher: Fetcher = fetch) {
  async function get<T>(path: string, body?: object): Promise<T> {
    return boundedJson(await fetcher(GMAIL_ROOT + path, {
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, redirect: 'error', signal: AbortSignal.timeout(45_000),
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }))
  }
  async function labels() {
    const profile = await get<{ emailAddress: string }>('/profile')
    if (profile.emailAddress.toLowerCase() !== PRESS_MAILBOX) throw new Error('FEEL THE DROP Gmail 계정이 필요합니다.')
    return (await get<{ labels: { id: string; name: string }[] }>('/labels')).labels
  }
  async function readyMessages(label: string, requestedMessageId?: string) {
    const entries = new Map<string, { id: string; threadId: string }>()
    let pageToken: string | undefined
    do {
      const query = new URLSearchParams({ labelIds: label, maxResults: '100' })
      if (pageToken) query.set('pageToken', pageToken)
      const page = await get<{ messages?: { id?: string; threadId: string }[]; nextPageToken?: string }>('/messages?' + query)
      for (const message of page.messages ?? []) {
        if (message.id && (!requestedMessageId || message.id === requestedMessageId)) entries.set(message.id, { id: message.id, threadId: message.threadId })
      }
      pageToken = page.nextPageToken
    } while (pageToken)
    if (requestedMessageId && !entries.has(requestedMessageId)) throw new Error('지정 메시지에 PR/READY 라벨이 없습니다.')
    return [...entries.values()]
  }
  return {
    labels,
    readyMessages,
    createDoneLabel: () => get<{ id: string; name: string }>('/labels', { name: PRESS_DONE_LABEL }),
    message: (id: string) => get<GmailThread['messages'][number]>('/messages/' + encodeURIComponent(id) + '?format=full'),
    messageLabels: (id: string) => get<{ labelIds?: string[] }>('/messages/' + encodeURIComponent(id) + '?format=minimal'),
    async markDone(id: string, ready: string, done: string) {
      const result = await get<{ labelIds?: string[] }>('/messages/' + encodeURIComponent(id) + '/modify', { addLabelIds: [done], removeLabelIds: [ready] })
      if (!result.labelIds?.includes(done) || result.labelIds.includes(ready)) throw new Error('Gmail 라벨 변경 결과 불일치')
    },
    async readyThreads(onThreadError?: (id: string) => void, requestedMessageId?: string): Promise<GmailThread[]> {
      const profile = await get<{ emailAddress: string }>('/profile')
      if (profile.emailAddress.toLowerCase() !== PRESS_MAILBOX) throw new Error('FEEL THE DROP Gmail 계정이 필요합니다.')
      const labels = await get<{ labels: { id: string; name: string }[] }>('/labels')
      const label = labels.labels.find(item => item.name === PRESS_LABEL)
      if (!label) throw new Error('Gmail PR/READY 라벨이 없습니다.')
      const ids = new Set<string>()
      let pageToken: string | undefined
      do {
        const query = new URLSearchParams({ labelIds: label.id, maxResults: '100' })
        if (pageToken) query.set('pageToken', pageToken)
        const page = await get<{ messages?: { id?: string; threadId: string }[]; nextPageToken?: string }>('/messages?' + query)
        for (const message of page.messages ?? []) {
          if (!requestedMessageId || message.id === requestedMessageId) ids.add(message.threadId)
        }
        pageToken = page.nextPageToken
      } while (pageToken)
      if (requestedMessageId && ids.size !== 1) throw new Error('지정 메시지에 PR/READY 라벨이 없거나 대화를 식별할 수 없습니다.')
      const threads: GmailThread[] = []
      for (const id of ids) {
        try {
          const thread = await get<GmailThread>('/threads/' + encodeURIComponent(id) + '?format=full')
          if (thread.messages.some(message => (!requestedMessageId || message.id === requestedMessageId) && message.labelIds?.includes(label.id))) threads.push(thread)
        } catch (error) {
          if (!onThreadError) throw error
          onThreadError(id)
        }
      }
      return threads
    },
    async attachment(messageId: string, attachmentId: string) {
      const result = await get<{ data: string }>('/messages/' + encodeURIComponent(messageId) + '/attachments/' + encodeURIComponent(attachmentId))
      return Buffer.from(result.data, 'base64url')
    },
  }
}
