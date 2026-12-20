import { z } from 'zod'
import { bytes, seal, open } from '@unishare/shared/crypto'
import { exportsByMime } from '@unishare/shared/constants'
import { id, secret, type TransferItem } from '@unishare/shared/protocol'
import { check, json, type Env } from '../common.ts'
import { digest, token } from './pairing.ts'

const scope = 'https://www.googleapis.com/auth/drive.file'
const base = 'https://www.googleapis.com/drive/v3/files'
const redirect = (env: Env) => env.APP_ORIGIN + '/oauth/google'
async function key(env: Env) {
  check(
    env.TOKEN_ENCRYPTION_KEY && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET,
    503,
    'drive_not_configured',
  )
  const raw = bytes(env.TOKEN_ENCRYPTION_KEY)
  check(raw.length === 32, 503, 'invalid_drive_config')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
export async function start(env: Env) {
  await key(env)
  const state = token(),
    verifier = token()
  const challenge = (await digest(verifier)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    response_type: 'code',
    redirect_uri: redirect(env),
    scope: 'openid email ' + scope,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
  })
  return {
    url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params,
    state,
    verifier,
    expires: Date.now() + 600_000,
  }
}
async function exchange(env: Env, params: Record<string, string>) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      ...params,
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
    }),
  })
  check(res.ok, 401, 'google_reconnect_required')
  return z
    .object({
      access_token: z.string(),
      refresh_token: z.string().optional(),
      scope: z.string().optional(),
      expires_in: z.number(),
    })
    .parse(await res.json())
}
export const callback = z.strictObject({ state: secret, code: z.string().min(1).max(4096) })
export async function connect(env: Env, code: string, verifier: string) {
  const encryptionKey = await key(env)
  const result = await exchange(env, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirect(env),
  })
  check(result.refresh_token && result.scope?.split(' ').includes(scope), 403, 'drive_consent_required')
  const profile = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { authorization: 'Bearer ' + result.access_token },
  })
  check(profile.ok, 401, 'identity_unavailable')
  const { sub, email } = z
    .object({ sub: id, email: z.email(), email_verified: z.literal(true) })
    .parse(await profile.json())
  const box = await seal(
    encryptionKey,
    new Uint8Array(new TextEncoder().encode(result.refresh_token)),
    'gdrive:' + sub,
  )
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO host_accounts(id,email,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email',
    ).bind(sub, email, Date.now()),
    env.DB.prepare(
      "INSERT OR REPLACE INTO oauth_tokens(host_id,provider,encrypted_refresh_token,iv_b64,scope,updated_at) VALUES(?,'gdrive',?,?,?,?)",
    ).bind(sub, box.ciphertextB64, box.ivB64, scope, Date.now()),
  ])
  return sub
}
export async function disconnect(env: Env, host: string) {
  await env.DB.prepare("DELETE FROM oauth_tokens WHERE host_id=? AND provider='gdrive'").bind(host).run()
}
export async function access(env: Env, host: string) {
  const encryptionKey = await key(env)
  const row = await env.DB.prepare(
    "SELECT encrypted_refresh_token,iv_b64 FROM oauth_tokens WHERE host_id=? AND provider='gdrive'",
  )
    .bind(host)
    .first<{ encrypted_refresh_token: string; iv_b64: string }>()
  check(row, 403, 'drive_disconnected')
  const raw = await open(
    encryptionKey,
    { ivB64: row.iv_b64, ciphertextB64: row.encrypted_refresh_token },
    'gdrive:' + host,
  )
  const result = await exchange(env, {
    grant_type: 'refresh_token',
    refresh_token: new TextDecoder().decode(raw),
  })
  return { accessToken: result.access_token, expiresIn: result.expires_in }
}
export async function files(env: Env, host: string, url: URL) {
  const folder = id.parse(url.searchParams.get('folder') ?? 'root')
  const params = new URLSearchParams({
    q: "'" + folder + "' in parents and trashed=false",
    fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime)',
    pageSize: '100',
  })
  const page = url.searchParams.get('page')
  if (page) params.set('pageToken', page)
  const { accessToken } = await access(env, host)
  const res = await fetch(base + '?' + params, { headers: { authorization: 'Bearer ' + accessToken } })
  check(res.ok, 502, 'drive_list_failed')
  return json(await res.json())
}
export async function download(env: Env, host: string, item: TransferItem, range: string | null) {
  check(!item.isFolder && item.source === 'gdrive', 404, 'not_shared')
  const { accessToken } = await access(env, host)
  const headers = new Headers({ authorization: 'Bearer ' + accessToken })
  const path = base + '/' + encodeURIComponent(item.id)
  const format = Object.hasOwn(exportsByMime, item.mimeType)
    ? exportsByMime[item.mimeType as keyof typeof exportsByMime]
    : undefined
  if (range) {
    check(!format && /^bytes=\d+-\d*$/.test(range), 416, 'invalid_range')
    headers.set('range', range)
  }
  const endpoint = format
    ? path + '/export?mimeType=' + encodeURIComponent(format[0])
    : path + '?alt=media'
  const res = await fetch(endpoint, { headers })
  check(res.ok, res.status === 416 ? 416 : 502, 'drive_download_failed')
  const name = encodeURIComponent(item.name + (format?.[1] ?? '')).replaceAll("'", '%27')
  const out = new Headers({
    'Content-Disposition': "attachment; filename*=UTF-8''" + name,
    'Content-Type': format?.[0] ?? 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  for (const k of ['content-length', 'content-range', 'accept-ranges'])
    if (res.headers.has(k)) out.set(k, res.headers.get(k)!)
  return new Response(res.body, { status: res.status, headers: out })
}
