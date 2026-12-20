import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { z } from 'zod'
import { deviceName, join } from '@unishare/shared/protocol'
import { check, failure, json, metric, stub, type Env } from './common.ts'
import { digest, issue, lock, token } from './services/pairing.ts'
export { SessionDO } from './durable-objects/SessionDO.ts'
export { CodeLockDO } from './durable-objects/CodeLockDO.ts'

const app = new Hono<{ Bindings: Env }>()
app.onError((e) => failure(e))
app.notFound(() => json({ error: 'not_found' }, { status: 404 }))
app.use('*', async (c, next) => {
  const u = new URL(c.req.url)
  check(
    u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname),
    400,
    'https_required',
  )
  const origin = c.req.header('origin')
  check(!origin || origin === c.env.APP_ORIGIN || origin === u.origin, 403, 'origin_denied')
  if (c.req.header('upgrade')?.toLowerCase() === 'websocket') return next()
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Content-Type-Options', 'nosniff')
  await next()
})
const browserCors = cors({
  origin: (origin, c) => (origin === c.env.APP_ORIGIN ? origin : null),
  allowHeaders: ['Authorization', 'Content-Type', 'Range', 'X-Relay-Token'],
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  exposeHeaders: ['Content-Disposition', 'Content-Range', 'Accept-Ranges'],
})
app.use('*', (c, next) =>
  c.req.header('upgrade')?.toLowerCase() === 'websocket' ? next() : browserCors(c, next),
)
app.use(
  '*',
  bodyLimit({ maxSize: 64 * 1024, onError: () => json({ error: 'too_large' }, { status: 413 }) }),
)
app.get('/health', (c) =>
  c.json({
    ok: true,
    version: '0.3',
    turn: !!(c.env.CF_TURN_TOKEN_ID && c.env.CF_TURN_API_TOKEN),
    relay: !!(c.env.B2_KEY_ID && c.env.B2_APP_KEY),
    drive: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET && c.env.TOKEN_ENCRYPTION_KEY),
  }),
)

async function budget(env: Env, req: Request, group: string, limit: number) {
  const ip = req.headers.get('cf-connecting-ip') ?? 'local'
  const key = group + ':' + (await digest(ip))
  const ticket = token()
  const r = await lock(env, key, 'reserve', { ticket, limit })
  await r.body?.cancel()
  check(r.ok, 429, 'rate_limited')
  return () => lock(env, key, 'refund', { ticket })
}
function internal(env: Env, id: string, op: string, data: object) {
  return stub(env.SESSION_DO, id).fetch('https://room/' + op, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}
app.post('/sessions', async (c) => {
  await budget(c.env, c.req.raw, 'create', 30)
  const { deviceName: name } = z.strictObject({ deviceName }).parse(await c.req.json())
  const sessionId = crypto.randomUUID()
  const invite = await issue(c.env, sessionId)
  const res = await internal(c.env, sessionId, 'init', { ...invite, deviceName: name })
  check(res.ok, 503, 'session_unavailable')
  metric(c.env, 'created')
  return json({ ...invite, ...(await res.json<object>()) }, { status: 201 })
})
app.post('/join', async (c) => {
  const refund = await budget(c.env, c.req.raw, 'join', 5)
  const input = join.parse(await c.req.json())
  const key = input.code ?? 'qr:' + (await digest(input.token!))
  const lookup = await lock(c.env, key, 'lookup')
  if (!lookup.ok) {
    await lookup.body?.cancel()
    metric(c.env, 'invalid_invite')
    return json({ error: 'invalid_invite' }, { status: 404 })
  }
  const { sessionId, binding, alias } = await lookup.json<{
    sessionId: string
    binding: string
    alias?: string
  }>()
  if (alias) {
    const res = await lock(c.env, alias, 'lookup', { binding })
    await res.body?.cancel()
    check(res.ok, 404, 'invalid_invite')
  }
  try {
    await crypto.subtle.importKey(
      'jwk',
      input.pubKeyJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    )
  } catch {
    await internal(c.env, sessionId, 'failed-key', { binding })
    return json({ error: 'invalid_public_key' }, { status: 400 })
  }
  const res = await internal(c.env, sessionId, 'request', {
    binding,
    deviceName: input.deviceName,
    pubKeyJwk: input.pubKeyJwk,
  })
  if (res.ok) await refund()
  metric(c.env, res.ok ? 'join_requested' : 'join_failed')
  if (res.status === 410) {
    await res.body?.cancel()
    return json({ error: 'invalid_invite' }, { status: 404 })
  }
  return res
})
app.post('/admin/sessions/:sessionId/takedown', async (c) => {
  check(
    c.env.ADMIN_TOKEN && c.req.header('Authorization') === 'Bearer ' + c.env.ADMIN_TOKEN,
    403,
    'forbidden',
  )
  return internal(c.env, z.uuid().parse(c.req.param('sessionId')), 'takedown', {})
})
app.all('/sessions/:sessionId/*', async (c) => {
  const id = z.uuid().parse(c.req.param('sessionId'))
  const path = new URL(c.req.url).pathname.slice(('/sessions/' + id).length)
  // Namespace-only operations (/init, /request, /takedown) must never be forwarded.
  check(
    /^\/(ws|state|code|end|leave|ice|reports|drive\/(start|connect|picker|files|disconnect|download\/[\w-]+)|relay\/[\w-]+\/(start|part|complete|download|done))$/.test(
      path,
    ),
    404,
    'not_found',
  )
  if (['/ice', '/reports', '/code', '/drive/start', '/drive/connect'].includes(path))
    await budget(c.env, c.req.raw, path, 30)
  return stub(c.env.SESSION_DO, id).fetch(c.req.raw)
})
export default app
