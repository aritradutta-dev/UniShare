import { z } from 'zod'
import { MAX_GUESTS } from '@unishare/shared/constants'
import {
  control,
  type Activity,
  type PublicKey,
  type ServerMessage,
  type TransferItem,
} from '@unishare/shared/protocol'
import { check, Failure, failure, json, metric, type Env } from '../common.ts'
import { issue, token, lock, digest } from '../services/pairing.ts'
import { ice } from '../services/turn.ts'
import * as drive from '../services/google-drive.ts'
import { bucket, reservation, type Relay } from '../services/b2.ts'

type Peer = {
  peerId: string
  deviceName: string
  role: 'host' | 'guest'
  approved: boolean
  credential: string
  connection?: string
  pubKeyJwk?: PublicKey
  hostPubKeyJwk?: PublicKey
  binding: string
  requested: number
}
type Room = {
  sessionId: string
  code: string
  binding: string
  expiresAt: number
  locked: boolean
  peers: Peer[]
  items: TransferItem[]
  activity: Activity[]
  last: number
  warned: boolean
  relayBytes: number
  relay: Relay[]
  account?: string
  relayAuthorized: boolean
  oauth?: { verifier: string; state: string; expires: number }
}
type Attachment = Pick<Peer, 'peerId' | 'role' | 'deviceName' | 'approved' | 'connection'> & {
  window: number
  count: number
}
type Cleanup = { prefix: string; exact: boolean; uploadId?: string }
const PENDING_TTL = 90_000
const hostOnly = (p: Peer) => check(p.role === 'host', 403, 'host_only')
const send = (ws: WebSocket | undefined, msg: ServerMessage) => {
  if (ws?.readyState === 1) ws.send(JSON.stringify(msg))
}
function close(
  ws: WebSocket | undefined,
  reason: 'removed' | 'denied' | 'timeout' | 'host_ended' | 'locked',
) {
  send(ws, { type: 'SESSION_ENDED', reason })
  if (ws?.readyState === 1) ws.close(4001, reason)
}

export class SessionDO {
  ctx: DurableObjectState
  env: Env
  room?: Room
  warn: number
  kill: number
  cleaning = false
  private lastTimerSync = 0
  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx
    this.env = env
    this.room = ctx.storage.kv.get<Room>('room')
    this.warn = Number(env.SESSION_IDLE_WARN_MS)
    this.kill = Number(env.SESSION_IDLE_KILL_MS)
    check(this.warn > 0 && this.kill > this.warn, 500, 'invalid_timeout_config')
  }
  get kv() {
    return this.ctx.storage.kv
  }
  sockets() {
    return this.ctx.getWebSockets()
  }
  socket(p: Peer) {
    return this.ctx
      .getWebSockets(p.peerId)
      .find((ws) => ws.readyState === 1 && ws.deserializeAttachment()?.connection === p.connection)
  }
  save() {
    if (this.room) this.kv.put('room', this.room)
  }
  live() {
    const r = this.room
    check(r, 410, 'session_ended')
    if (r.last + this.kill <= Date.now()) {
      this.end('timeout')
      throw new Failure(410, 'session_ended')
    }
    return r
  }
  verify(p: Peer) {
    const r = this.live()
    check(r.peers.includes(p) && p.approved, 403, 'not_approved')
    return r
  }
  broadcast(msg: ServerMessage) {
    for (const p of this.room?.peers ?? []) if (p.approved) send(this.socket(p), msg)
  }
  touch() {
    const r = this.live()
    const extended = r.warned
    const refresh = Date.now() - this.lastTimerSync >= 5000
    r.last = Date.now()
    r.warned = false
    this.save()
    if (extended) {
      this.ctx.waitUntil(this.schedule())
    }
    if (extended || refresh) {
      this.lastTimerSync = r.last
      this.broadcast({ type: 'SESSION_EXTENDED', expiresAt: r.last + this.kill })
    }
  }
  state(p: Peer) {
    const r = this.verify(p)
    return {
      self: p.peerId,
      expiresAt: r.last + this.kill,
      activity: r.activity,
      peers: r.peers
        .filter((a) => a.approved)
        .map((a) => ({
          peerId: a.peerId,
          role: a.role,
          deviceName: a.deviceName,
          online: !!this.socket(a),
        })),
    }
  }
  roster() {
    for (const p of this.room?.peers ?? [])
      if (p.approved) send(this.socket(p), { type: 'SESSION_STATE', ...this.state(p) })
  }
  prompt(p: Peer) {
    send(this.socket(this.live().peers[0]), {
      type: 'JOIN_REQUEST',
      peerId: p.peerId,
      deviceName: p.deviceName,
      pubKeyJwk: p.pubKeyJwk!,
      binding: p.binding,
    })
  }
  remove(p: Peer, reason: 'removed' | 'denied') {
    const r = this.live()
    check(p.role === 'guest', 403, 'cannot_remove_host')
    if (!p.approved) send(this.socket(r.peers[0]), { type: 'JOIN_CANCELLED', peerId: p.peerId })
    r.peers = r.peers.filter((a) => a !== p)
    this.clearMailbox(p)
    for (const [k, m] of this.kv.list<ServerMessage>({ prefix: 'mail:' })) {
      if ('fromPeerId' in m && m.fromPeerId === p.peerId) this.kv.delete(k)
    }
    close(this.socket(p), reason)
    this.save()
  }
  prune() {
    for (const p of this.live().peers)
      if (!p.approved && p.requested + PENDING_TTL <= Date.now()) this.remove(p, 'denied')
  }
  clearMailbox(p: Peer, ws?: WebSocket) {
    for (const [k, m] of this.kv.list<ServerMessage>({ prefix: 'mail:' + p.peerId + ':' })) {
      if (ws) send(ws, m)
      this.kv.delete(k)
    }
  }
  queue(p: Peer, msg: ServerMessage) {
    const prefix = 'mail:' + p.peerId + ':'
    const entries = [...this.kv.list<ServerMessage>({ prefix })]
    const size = entries.reduce((n, [, m]) => n + JSON.stringify(m).length, JSON.stringify(msg).length)
    check(entries.length < 50 && size <= 1_500_000, 429, 'mailbox_full')
    const seq = (this.kv.get<number>('sequence') ?? 0) + 1
    this.kv.put('sequence', seq)
    this.kv.put(prefix + String(seq).padStart(16, '0'), msg)
  }
  async schedule() {
    let next = Infinity
    const r = this.room
    if (r) {
      next = r.last + (r.warned ? this.kill : this.warn)
      for (const p of r.peers) if (!p.approved) next = Math.min(next, p.requested + PENDING_TTL)
    }
    if (this.kv.get<Cleanup[]>('cleanup')?.length) next = Math.min(next, Date.now() + 15_000)
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next)
    else await this.ctx.storage.deleteAlarm()
  }
  async alarm() {
    const r = this.room
    if (r && Date.now() >= r.last + this.kill) this.end('timeout')
    else if (r) {
      this.prune()
      if (!r.warned && Date.now() >= r.last + this.warn) {
        r.warned = true
        this.save()
        this.broadcast({ type: 'SESSION_WARNING', expiresAt: r.last + this.kill })
      }
    }
    await this.clean()
    await this.schedule()
  }
  enqueue(task: Cleanup) {
    const list = this.kv.get<Cleanup[]>('cleanup') ?? []
    this.kv.put('cleanup', [...list, task])
    this.ctx.waitUntil(this.schedule())
    this.ctx.waitUntil(this.clean())
  }
  async clean() {
    if (this.cleaning) return
    const first = this.kv.get<Cleanup[]>('cleanup')?.[0]
    if (!first) return
    this.cleaning = true
    try {
      const b = await bucket(this.env)
      if (first.uploadId) await b.abort(first.prefix, first.uploadId)
      if (await b.purge(first.prefix, first.exact)) {
        const tasks = this.kv.get<Cleanup[]>('cleanup')!
        this.kv.put('cleanup', tasks.slice(1))
      }
    } catch {
      metric(this.env, 'cleanup_retry')
    } finally {
      this.cleaning = false
    }
  }
  end(reason: 'timeout' | 'host_ended' | 'locked') {
    const r = this.room
    if (!r) return
    this.room = undefined
    this.kv.delete('room')
    for (const [k] of this.kv.list({ prefix: 'mail:' })) this.kv.delete(k)
    this.kv.delete('sequence')
    for (const ws of this.sockets()) close(ws, reason)
    if (r.relayBytes) this.enqueue({ prefix: 'sessions/' + r.sessionId + '/', exact: false })
    metric(this.env, 'ended_' + reason)
  }
  async fetch(req: Request) {
    try {
      return await this.handle(req)
    } catch (e) {
      return failure(e)
    }
  }
  async handle(req: Request) {
    const url = new URL(req.url)
    if (url.pathname === '/init') {
      check(!this.room, 409, 'already_created')
      const { sessionId, code, binding, expiresAt, deviceName } = await req.json<
        Room & { deviceName: string }
      >()
      const host: Peer = {
        deviceName,
        peerId: crypto.randomUUID(),
        credential: token(),
        approved: true,
        role: 'host',
        binding,
        requested: Date.now(),
      }
      this.room = {
        sessionId,
        code,
        binding,
        expiresAt,
        locked: false,
        peers: [host],
        items: [],
        activity: [],
        last: Date.now(),
        warned: false,
        relayBytes: 0,
        relay: [],
        relayAuthorized: false,
      }
      this.save()
      await this.schedule()
      return json({ peerId: host.peerId, credential: host.credential })
    }
    const r = this.live()
    if (url.pathname === '/failed-key') {
      const { binding } = await req.json<{ binding: string }>()
      if (r.binding === binding) await this.failedInvite(r, binding)
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/takedown') {
      this.end('locked')
      return json({ ok: true })
    }
    if (url.pathname === '/request') {
      const { binding, deviceName, pubKeyJwk } = await req.json<Peer>()
      this.prune()
      check(binding === r.binding && !r.locked && Date.now() < r.expiresAt, 404, 'invalid_invite')
      check(r.peers.length <= MAX_GUESTS, 409, 'room_full')
      const guest: Peer = {
        peerId: crypto.randomUUID(),
        credential: token(),
        deviceName,
        pubKeyJwk,
        binding,
        role: 'guest',
        approved: false,
        requested: Date.now(),
      }
      r.peers.push(guest)
      this.save()
      this.prompt(guest)
      await this.schedule()
      return json(
        {
          sessionId: r.sessionId,
          peerId: guest.peerId,
          credential: guest.credential,
          binding,
          hostId: r.peers[0].peerId,
        },
        { status: 202 },
      )
    }
    const prefix = '/sessions/' + r.sessionId + '/'
    check(url.pathname.startsWith(prefix), 404, 'not_found')
    const path = url.pathname.slice(prefix.length)
    const protocols =
      req.headers
        .get('sec-websocket-protocol')
        ?.split(',')
        .map((s) => s.trim()) ?? []
    const auth =
      path === 'ws'
        ? protocols.find((s) => s.startsWith('auth.'))?.slice(5)
        : req.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1]
    this.prune()
    const p = r.peers.find((a) => a.credential === auth)
    check(p, 401, 'unauthorized')
    if (path === 'ws') {
      check(
        req.method === 'GET' &&
          req.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
          protocols.includes('unishare'),
        426,
        'upgrade_required',
      )
      return this.upgrade(p)
    }
    if (path === 'leave' && req.method === 'POST') {
      this.remove(p, 'removed')
      this.roster()
      return json({ ok: true })
    }
    this.verify(p)
    const action = req.method + ' ' + path
    if (action === 'GET state')
      return json({ ...this.state(p), items: r.items, driveConnected: !!r.account })
    if (action === 'POST end') {
      hostOnly(p)
      this.end('host_ended')
      return json({ ok: true })
    }
    if (action === 'POST code') {
      hostOnly(p)
      const previous = r.binding
      const invite = await issue(this.env, r.sessionId)
      this.verify(p)
      check(previous === r.binding, 409, 'invite_changed')
      for (const guest of r.peers) if (!guest.approved) this.remove(guest, 'denied')
      r.code = invite.code
      r.expiresAt = invite.expiresAt
      r.binding = invite.binding
      r.locked = false
      this.touch()
      return json(invite)
    }
    if (action === 'GET ice') {
      check(
        r.peers.some((a) => a.role === 'guest' && a.approved),
        403,
        'pair_first',
      )
      const data = await ice(this.env)
      this.verify(p)
      return json(data)
    }
    if (action === 'POST reports') {
      const { reason } = z
        .strictObject({ reason: z.enum(['spam', 'illegal_content', 'harassment', 'other']) })
        .parse(await req.json())
      check(this.env.REPORT_SALT, 503, 'reports_not_configured')
      const hash = await digest(
        this.env.REPORT_SALT + ':' + (req.headers.get('cf-connecting-ip') ?? 'local'),
      )
      const reportId = crypto.randomUUID()
      await this.env.DB.prepare('INSERT INTO abuse_reports VALUES(?,?,?,?,?)')
        .bind(reportId, r.sessionId, hash, reason, Date.now())
        .run()
      return json({ reportId }, { status: 201 })
    }
    if (path.startsWith('drive/')) return this.drive(req, p, path.slice(6))
    if (path.startsWith('relay/')) return this.relay(req, p, path.split('/')[1], path.split('/')[2])
    throw new Failure(405, 'method_not_allowed')
  }
  upgrade(p: Peer) {
    const [client, ws] = Object.values(new WebSocketPair())
    const old = this.socket(p)
    p.connection = crypto.randomUUID()
    this.save()
    old?.close(4000, 'reconnected')
    this.ctx.acceptWebSocket(ws, [p.peerId])
    const { peerId, role, deviceName, approved, connection } = p
    ws.serializeAttachment({
      peerId,
      role,
      deviceName,
      approved,
      connection,
      window: Date.now(),
      count: 0,
    })
    const r = this.live()
    if (!p.approved) send(ws, { type: 'PENDING' })
    else {
      if (p.role === 'host') {
        for (const guest of r.peers) if (!guest.approved) this.prompt(guest)
        if (r.locked) send(ws, { type: 'CODE_LOCKED' })
      } else send(ws, { type: 'HOST_DECISION', approved: true, peerId, hostPubKeyJwk: p.hostPubKeyJwk })
      this.roster()
      send(ws, { type: 'TRANSFER_LIST_SYNC', items: r.items })
      if (r.warned) send(ws, { type: 'SESSION_WARNING', expiresAt: r.last + this.kill })
      this.clearMailbox(p, ws)
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'Sec-WebSocket-Protocol': 'unishare' },
    })
  }
  webSocketClose(ws: WebSocket) {
    const a: Attachment = ws.deserializeAttachment()
    const p = this.room?.peers.find((t) => t.connection === a.connection)
    if (p) {
      p.connection = undefined
      this.save()
      if (p.approved) this.roster()
    }
    if (ws.readyState < 3) ws.close(1000, 'closed')
  }
  webSocketError(ws: WebSocket) {
    this.webSocketClose(ws)
  }
  async failedInvite(r: Room, binding: string) {
    const result = await lock(this.env, r.code, 'fail', { binding })
    if (!result.ok) {
      await result.body?.cancel()
      return
    }
    const { locked } = await result.json<{ locked: boolean }>()
    if (locked && this.room === r && r.binding === binding) {
      r.locked = true
      for (const other of r.peers) if (!other.approved) this.remove(other, 'denied')
      this.save()
      metric(this.env, 'code_locked')
      send(this.socket(r.peers[0]), { type: 'CODE_LOCKED' })
    }
  }
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    try {
      const a: Attachment = ws.deserializeAttachment()
      const now = Date.now()
      if (now - a.window >= 1000) {
        a.count = 0
        a.window = now
      }
      if (++a.count > 60) {
        ws.close(4008, 'rate_limited')
        return
      }
      ws.serializeAttachment(a)
      this.prune()
      const r = this.live()
      const warned = r.warned
      const p = r.peers.find((t) => t.peerId === a.peerId && t.connection === a.connection)
      check(p?.approved, 403, 'not_approved')
      check(typeof raw === 'string' && raw.length <= 730_000, 413, 'invalid_frame')
      const m = control.parse(JSON.parse(raw))
      switch (m.type) {
        case 'HOST_DECISION': {
          hostOnly(p)
          const guest = r.peers.find((t) => t.peerId === m.peerId && !t.approved)
          check(guest, 404, 'not_pending')
          if (!m.approved) {
            this.remove(guest, 'denied')
            this.touch()
            await this.failedInvite(r, guest.binding)
            return
          }
          check(m.hostPubKeyJwk, 400, 'host_key_required')
          try {
            await crypto.subtle.importKey(
              'jwk',
              m.hostPubKeyJwk,
              { name: 'ECDH', namedCurve: 'P-256' },
              false,
              [],
            )
          } catch {
            throw new Failure(400, 'invalid_public_key')
          }
          this.verify(p)
          check(
            r.peers.includes(guest) && !guest.approved && guest.requested + PENDING_TTL > Date.now(),
            409,
            'request_expired',
          )
          guest.approved = true
          guest.hostPubKeyJwk = m.hostPubKeyJwk
          const target = this.socket(guest)
          if (target) {
            target.serializeAttachment({ ...target.deserializeAttachment(), approved: true })
            send(target, m)
            send(target, { type: 'TRANSFER_LIST_SYNC', items: r.items })
          }
          metric(this.env, 'approved_ms', now - guest.requested)
          this.roster()
          break
        }
        case 'KICK': {
          hostOnly(p)
          const guest = r.peers.find((t) => t.peerId === m.peerId)
          check(guest, 404, 'unknown_peer')
          this.remove(guest, 'removed')
          this.roster()
          break
        }
        case 'END_SESSION':
          hostOnly(p)
          this.end('host_ended')
          return
        case 'TRANSFER_LIST_SYNC': {
          hostOnly(p)
          check(new TextEncoder().encode(raw).length <= 65_536, 413, 'manifest_too_large')
          check(new Set(m.items.map((i) => i.id)).size === m.items.length, 400, 'duplicate_item')
          check(r.account || !m.items.some((i) => i.source === 'gdrive'), 403, 'drive_disconnected')
          this.sync(m.items)
          break
        }
        case 'DOWNLOAD': {
          check(
            r.items.some((i) => i.id === m.itemId),
            404,
            'not_shared',
          )
          const event = { ...m, peerId: p.peerId, ts: now }
          r.activity = [...r.activity, event].slice(-50)
          this.broadcast(event)
          metric(this.env, m.mode + '_' + m.status)
          break
        }
        case 'WEBRTC_SIGNAL':
        case 'CHAT_FALLBACK':
        case 'TYPING':
        case 'CHAT_RECEIPT': {
          const dest = r.peers.find((t) => t.peerId === m.toPeerId && t.approved && t !== p)
          check(dest, 404, 'unknown_peer')
          const target = this.socket(dest)
          const msg = { ...m, fromPeerId: p.peerId, ts: now }
          if (target) send(target, msg)
          else if (m.type === 'CHAT_FALLBACK' || m.type === 'CHAT_RECEIPT') this.queue(dest, msg)
          else throw new Failure(409, 'peer_offline')
          break
        }
        case 'ACTIVITY_HEARTBEAT':
        case 'EXTEND_SESSION':
          break
      }
      this.touch()
      if (!warned && m.type === 'EXTEND_SESSION')
        send(ws, { type: 'SESSION_EXTENDED', expiresAt: r.last + this.kill })
    } catch (e) {
      send(ws, { type: 'ERROR', error: e instanceof Failure ? e.message : 'invalid_message' })
    }
  }
  sync(items: TransferItem[]) {
    const r = this.live()
    for (const file of [...r.relay]) {
      const old = r.items.find((i) => file.key.endsWith('/' + i.id))
      if (
        !items.some(
          (i) =>
            i.id === old?.id &&
            i.source === old.source &&
            i.size === old.size &&
            i.addedAt === old.addedAt,
        )
      )
        this.drop(file)
    }
    r.items = items
    this.save()
    this.broadcast({ type: 'TRANSFER_LIST_SYNC', items })
  }
  async drive(req: Request, p: Peer, path: string) {
    const r = this.verify(p)
    this.touch()
    if (req.method === 'GET' && path.startsWith('download/')) {
      const item = r.items.find((i) => i.id === path.slice(9))
      check(item && r.account, 404, 'not_shared')
      const host = r.account
      const result = await drive.download(this.env, host, item, req.headers.get('Range'))
      this.verify(p)
      check(
        r.account === host &&
          r.items.some((i) => i.id === item.id && i.source === 'gdrive' && i.addedAt === item.addedAt),
        404,
        'not_shared',
      )
      return result
    }
    hostOnly(p)
    const op = req.method + ' ' + path
    if (op === 'POST start') {
      const { url, ...auth } = await drive.start(this.env)
      this.verify(p)
      r.oauth = auth
      this.save()
      return json({ url, state: auth.state })
    }
    if (op === 'POST connect') {
      const input = drive.callback.parse(await req.json())
      const auth = r.oauth
      check(auth && auth.expires > Date.now() && auth.state === input.state, 403, 'invalid_state')
      delete r.oauth
      this.save()
      const host = await drive.connect(this.env, input.code, auth.verifier)
      this.verify(p)
      if (host !== r.account) this.sync(r.items.filter((i) => i.source !== 'gdrive'))
      r.account = host
      this.save()
      return json({ connected: true })
    }
    check(r.account, 403, 'drive_disconnected')
    if (op === 'DELETE disconnect') {
      const account = r.account
      delete r.oauth
      this.sync(r.items.filter((i) => i.source !== 'gdrive'))
      await drive.disconnect(this.env, account)
      if (this.room === r && r.account === account) {
        delete r.account
        this.sync(r.items.filter((i) => i.source !== 'gdrive'))
      }
      return json({ connected: false })
    }
    if (op === 'GET picker') return json(await drive.access(this.env, r.account))
    if (op === 'GET files') return drive.files(this.env, r.account, new URL(req.url))
    throw new Failure(405, 'method_not_allowed')
  }
  drop(file: Relay) {
    const r = this.live()
    r.relay = r.relay.filter((f) => f !== file)
    this.save()
    this.enqueue({
      prefix: file.key,
      exact: true,
      uploadId: file.status === 'ready' ? undefined : file.uploadId,
    })
  }
  async relay(req: Request, p: Peer, id: string, action: string) {
    check(req.method === 'POST', 405, 'method_not_allowed')
    const r = this.verify(p)
    const item = r.items.find((i) => i.id === id && !i.isFolder && i.source !== 'gdrive')
    check(item, 404, 'not_shared')
    this.touch()
    const existing = r.relay.find((f) => f.key.endsWith('/' + id))
    if (action === 'start') {
      hostOnly(p)
      check(
        r.account ||
          r.relayAuthorized ||
          (this.env.RELAY_HOST_TOKEN && req.headers.get('X-Relay-Token') === this.env.RELAY_HOST_TOKEN),
        403,
        'relay_login_required',
      )
      check(!existing && r.relay.length < 20, 409, 'relay_busy')
      const file = reservation(r.sessionId, id, item.size)
      const pending = this.kv.get<Cleanup[]>('cleanup') ?? []
      check(pending.length < 32 && !pending.some((t) => t.prefix === file.key), 409, 'cleanup_pending')
      check(r.relayBytes + file.bytes <= Number(this.env.RELAY_SESSION_CAP_BYTES), 413, 'quota_exceeded')
      if (!r.account) r.relayAuthorized = true
      r.relayBytes += file.bytes
      r.relay.push(file)
      this.save()
      try {
        const b = await bucket(this.env)
        const uploadId = await b.initiate(file.key)
        if (this.room !== r || !r.relay.includes(file)) {
          this.enqueue({ prefix: file.key, exact: true, uploadId })
          throw new Failure(410, 'cancelled')
        }
        file.uploadId = uploadId
        file.status = 'uploading'
        this.save()
        return json({ parts: file.parts, bytes: file.bytes, key: file.key })
      } catch (e) {
        if (this.room === r && r.relay.includes(file)) {
          r.relay = r.relay.filter((t) => t !== file)
          r.relayBytes -= file.bytes
          this.save()
        }
        throw e
      }
    }
    check(existing, 404, 'no_relay')
    const active = () => {
      this.verify(p)
      check(r.relay.includes(existing), 410, 'cancelled')
    }
    if (action === 'download') {
      check(existing.status === 'ready', 409, 'not_ready')
      const info = await (await bucket(this.env)).sign(existing)
      active()
      existing.readers = [...new Set([...(existing.readers ?? []), p.peerId])]
      this.save()
      return json({ ...info, parts: existing.parts, bytes: existing.bytes })
    }
    if (action === 'done') {
      check(
        p.role === 'host' || (existing.status === 'ready' && existing.readers?.includes(p.peerId)),
        403,
        'download_required',
      )
      this.drop(existing)
      return json({ ok: true })
    }
    hostOnly(p)
    check(existing.status === 'uploading', 409, 'not_uploading')
    if (action === 'part') {
      const { part } = z.strictObject({ part: z.int().positive() }).parse(await req.json())
      const info = await (await bucket(this.env)).sign(existing, part)
      active()
      return json(info)
    }
    check(action === 'complete', 404, 'unknown_action')
    const { etags } = z
      .strictObject({
        etags: z.array(z.string().regex(/^"?[a-zA-Z0-9-]{1,128}"?$/)).length(existing.parts),
      })
      .parse(await req.json())
    active()
    check(existing.status === 'uploading', 409, 'not_uploading')
    existing.status = 'completing'
    this.save()
    try {
      await (await bucket(this.env)).complete(existing, etags)
      if (this.room !== r || !r.relay.includes(existing)) {
        this.enqueue({ prefix: existing.key, exact: true })
        throw new Failure(410, 'cancelled')
      }
      existing.status = 'ready'
      this.save()
      return json({ ok: true })
    } catch (e) {
      if (this.room === r && r.relay.includes(existing)) {
        existing.status = 'uploading'
        this.save()
      }
      throw e
    }
  }
}
