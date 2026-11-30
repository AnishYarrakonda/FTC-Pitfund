import { describe, expect, it } from 'vitest'

import { hasBearerSecret } from '@/lib/server/webhooks'

const withAuth = (value?: string) => new Request('http://127.0.0.1/api/cron/daily', { headers: value === undefined ? {} : { authorization: value } })

describe('hasBearerSecret (cron and revalidate)', () => {
  const secret = 'a-cron-secret-that-is-long-enough'

  it('accepts exactly `Bearer <secret>`', () => {
    expect(hasBearerSecret(withAuth(`Bearer ${secret}`), secret)).toBe(true)
  })

  it('refuses a wrong, partial, longer or missing header', () => {
    for (const value of [undefined, '', secret, `Bearer ${secret.slice(0, -1)}`, `Bearer ${secret}x`, `bearer ${secret}`, `Bearer  ${secret}`]) {
      expect(hasBearerSecret(withAuth(value), secret)).toBe(false)
    }
  })

  it('fails closed when the secret is unset', () => {
    expect(hasBearerSecret(withAuth('Bearer '), undefined)).toBe(false)
    expect(hasBearerSecret(withAuth('Bearer '), '')).toBe(false)
  })
})
