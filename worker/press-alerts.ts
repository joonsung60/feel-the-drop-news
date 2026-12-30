import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

export type PressAlertKind = 'telegram-unknown' | 'telegram-rejected'

export async function writePressAlert(kind: PressAlertKind, messageId: string, articleId: string, recipient: number, attempt = '', articleTitle = '') {
  const directory = resolve(__dirname, '../logs/press-alerts')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const key = createHash('sha256').update(JSON.stringify([kind, messageId, recipient, attempt])).digest('hex')
  const incident = { kind, messageId, articleId, recipient, articleTitle: articleTitle.replace(/[\s\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, 120), time: new Date().toISOString() }
  try {
    await writeFile(resolve(directory, key + '.json'), JSON.stringify(incident) + '\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}
