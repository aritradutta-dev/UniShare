import { CODE_TTL } from '@unishare/shared/constants'
import { base64 } from '@unishare/shared/crypto'
import { check, stub, Failure, type Env } from '../common.ts'

export function code() {
  const buf = new Uint32Array(1)
  do crypto.getRandomValues(buf)
  while (buf[0] >= 4_294_000_000)
  return (buf[0] % 1_000_000).toString().padStart(6, '0')
}
export function token() {
  return base64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
export async function digest(value: string) {
  return base64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}
export function lock(env: Env, key: string, op: string, payload: object = {}) {
  return stub(env.CODE_LOCK_DO, key).fetch('https://lock/' + op, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}
export async function issue(env: Env, sessionId: string) {
  const qrToken = token(),
    binding = await digest(qrToken)
  const claim = { sessionId, binding, expiresAt: Date.now() + CODE_TTL }
  for (let i = 0; i < 6; i++) {
    const alias = code()
    const res = await lock(env, alias, 'claim', claim)
    if (res.status === 409) continue
    check(res.ok, 503, 'pairing_unavailable')
    const qr = await lock(env, 'qr:' + binding, 'claim', { ...claim, alias })
    check(qr.ok, 503, 'pairing_unavailable')
    return { ...claim, code: alias, qrToken, joinUrl: env.APP_ORIGIN + '/j/' + qrToken }
  }
  throw new Failure(503, 'codes_busy')
}
