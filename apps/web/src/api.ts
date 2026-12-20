export type Identity = { sessionId: string; peerId: string; credential: string }
export type Invite = {
  code: string
  qrToken: string
  joinUrl: string
  expiresAt: number
  binding: string
}
export type Guest = Identity & { binding: string; hostId: string }
export type Host = Identity & Invite
const errors: Record<string, string> = {
  reports_not_configured: 'This server has no reporting database configured.',
  drive_disconnected: 'Connect Google Drive and try again.',
  invalid_state: 'Google sign-in expired. Please reconnect.',
  unauthorized: 'Session access expired. Join again.',
  room_closed: 'This room is closed.',
  relay_busy: 'A relay transfer for this file is already in progress.',
  cleanup_pending: 'The previous transfer is being cleared. Try again in a few seconds.',
  relay_provider_error: 'Storage is unavailable. Try again or switch networks.',
  invalid_invite: 'That code is invalid or expired. Ask the sender for a new code.',
  room_full: 'This session already has five guests.',
  rate_limited: 'Too many attempts. Try again in five minutes.',
  origin_denied: 'This site is not in the API’s allowed origins.',
  session_ended: 'This session has ended.',
  relay_not_configured: 'The relay is unavailable. Keep both devices online and try a direct transfer.',
  relay_login_required:
    'Direct transfer failed. Try another network or ask the sender to connect Drive on a server with relay storage.',
  quota_exceeded: 'The 5 GiB relay limit has been reached.',
  drive_not_configured: 'Google Drive is not configured on this server.',
  invalid_drive_config: 'Google Drive encryption key is invalid (must be 32 base64 bytes).',
  drive_list_failed: 'Unable to list Google Drive files. Try reconnecting.',
  drive_download_failed: 'Unable to download this file from Google Drive.',
  identity_unavailable: 'Could not verify your Google account email. Try again.',
  google_reconnect_required: 'Reconnect Google Drive to continue.',
  drive_consent_required: 'Allow Drive access and try again.',
  not_pending: 'This request has expired.',
  request_expired: 'This request has expired.',
  invite_changed: 'A new code is already being generated. Try again.',
  invalid_input: 'Check your details and try again.',
  peer_offline: 'The other device is offline.',
  not_shared: 'This file is no longer shared.',
  mailbox_full: 'The offline message queue is full. Wait for the other device to reconnect.',
}
export const explain = (e: unknown) =>
  e instanceof Error ? (errors[e.message] ?? e.message) : 'Something went wrong. Try again.'
export class API {
  base: string
  fetch: typeof fetch = (...args) => fetch(...args)
  constructor(base: string) {
    this.base = base.replace(/\/$/, '')
  }
  async request<T>(
    path: string,
    body?: unknown,
    peer?: Identity,
    options: RequestInit = {},
  ): Promise<T> {
    const res = await this.response(path, body, peer, options)
    return res.json()
  }
  async response(path: string, body?: unknown, peer?: Identity, options: RequestInit = {}) {
    const url = this.base + (peer ? '/sessions/' + peer.sessionId : '') + path
    const headers = new Headers(options.headers)
    if (peer) headers.set('Authorization', 'Bearer ' + peer.credential)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    let res: Response
    try {
      res = await this.fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        ...options,
        headers,
        body: JSON.stringify(body),
        signal: options.signal ?? AbortSignal.timeout(20000),
      })
    } catch (e) {
      if (options.signal?.aborted) throw e
      throw new Error('Can’t reach the UniShare server. Check your connection and retry.')
    }
    if (!res.ok)
      throw new Error(
        (await res.json().catch(() => null))?.error ?? 'The request failed (' + res.status + ').',
      )
    return res
  }
  async connect(peer: Identity) {
    return new WebSocket(this.base.replace(/^http/, 'ws') + '/sessions/' + peer.sessionId + '/ws', [
      'unishare',
      'auth.' + peer.credential,
    ])
  }
}
