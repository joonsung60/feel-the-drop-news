import './bootstrap'
import { createServer } from 'node:http'
import { randomBytes, createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PRESS_MAILBOX } from './gmail-press'

async function main() {
  const clientId = process.env.GMAIL_CLIENT_ID
  const clientSecret = process.env.GMAIL_CLIENT_SECRET
  const modify = process.argv.includes('--modify')
  const scope = 'https://www.googleapis.com/auth/gmail.' + (modify ? 'modify' : 'readonly')
  if (!clientId || !clientSecret) throw new Error('GMAIL_CLIENT_ID와 GMAIL_CLIENT_SECRET을 설정하세요.')
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('로컬 OAuth 포트를 확인할 수 없습니다.')
  const redirectUri = 'http://127.0.0.1:' + address.port
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope, access_type: 'offline',
    prompt: 'consent', login_hint: PRESS_MAILBOX, state,
    code_challenge: challenge, code_challenge_method: 'S256',
  }).toString()
  console.log('다음 URL을 브라우저에서 열고 FEEL THE DROP Gmail 계정으로 승인하세요.\n' + url)
  const destination = join(__dirname, modify ? '.env.press-modify-oauth' : '.env.press-oauth')
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OAuth 승인 대기 시간 초과')), 5 * 60_000)
      server.on('request', async (request, response) => {
        const callback = new URL(request.url ?? '/', redirectUri)
        const code = callback.searchParams.get('code')
        if (!code || callback.searchParams.get('state') !== state) {
          response.writeHead(400).end('Invalid OAuth callback')
          return
        }
        try {
          const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
            body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret,
              code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
          })
          const tokens = await tokenResponse.json() as { refresh_token?: string; access_token?: string; scope?: string }
          if (!tokenResponse.ok || !tokens.refresh_token || !tokens.access_token) throw new Error('OAuth token exchange failed')
          if (modify && !tokens.scope?.split(' ').includes(scope)) throw new Error('Gmail modify permission was not granted')
          const profileResponse = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
            headers: { Authorization: 'Bearer ' + tokens.access_token }, signal: AbortSignal.timeout(30_000),
          })
          const profile = await profileResponse.json() as { emailAddress?: string }
          if (!profileResponse.ok || profile.emailAddress?.toLowerCase() !== PRESS_MAILBOX) throw new Error('Wrong Gmail account')
          await writeFile(destination, 'GMAIL_REFRESH_TOKEN=' + tokens.refresh_token + '\n', { mode: 0o600, flag: 'wx' })
          response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('OAuth approval complete. Close this window.')
          console.log('토큰을 ' + destination + '에 저장했습니다. 기존 파일은 덮어쓰지 않습니다.')
          clearTimeout(timer)
          resolve()
        } catch {
          response.writeHead(400).end('OAuth setup failed. Check account, token file and configuration.')
          clearTimeout(timer)
          reject(new Error('OAuth 설정 실패: 계정, OAuth 설정 또는 기존 토큰 파일을 확인하세요.'))
        }
      })
    })
  } finally {
    server.close()
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
