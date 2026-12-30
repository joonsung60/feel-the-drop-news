import './bootstrap'
import { managePressTelegram } from './press-delivery'

const [id, action = 'status', recipient, ...extra] = process.argv.slice(2)
if (!/^[a-zA-Z0-9_-]+$/.test(id ?? '') || extra.length ||
    (action === 'status' ? recipient !== undefined : !['received', 'not-received'].includes(action) || !/^[1-9]\d*$/.test(recipient ?? ''))) {
  console.error('사용법: press-telegram-review.ts MESSAGE_ID [status | received N | not-received N]')
  process.exitCode = 1
} else {
  managePressTelegram(id, action as 'status' | 'received' | 'not-received', recipient ? Number(recipient) : undefined)
    .catch(error => { console.error(error instanceof Error ? error.message : 'Telegram 상태 확인 실패'); process.exitCode = 1 })
}
