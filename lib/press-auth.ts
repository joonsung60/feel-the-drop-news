import { timingSafeEqual } from 'node:crypto'
import type { NextRequest } from 'next/server'
import { authorizeAdminRequest } from './admin-api-auth'

export function isPressBotRequest(request: NextRequest): boolean {
  const secret = process.env.PRESS_BOT_SECRET
  if (!secret || secret.length < 32) return false
  const expected = Buffer.from('Bearer ' + secret)
  const actual = Buffer.from(request.headers.get('authorization') ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export async function canReadPress(request: NextRequest): Promise<boolean> {
  return isPressBotRequest(request) || (await authorizeAdminRequest(request)).ok
}
