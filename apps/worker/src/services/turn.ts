import { check, type Env } from '../common.ts'
export async function ice(env: Env) {
  if (!env.CF_TURN_TOKEN_ID || !env.CF_TURN_API_TOKEN)
    return { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }], turn: false }
  const res = await fetch(
    'https://rtc.live.cloudflare.com/v1/turn/keys/' +
      encodeURIComponent(env.CF_TURN_TOKEN_ID) +
      '/credentials/generate-ice-servers',
    {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.CF_TURN_API_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: 600 }),
    },
  )
  check(res.ok, 502, 'turn_unavailable')
  const { iceServers } = await res.json<{ iceServers: unknown[] }>()
  check(Array.isArray(iceServers), 502, 'turn_unavailable')
  return { iceServers, turn: true, ttl: 600 }
}
