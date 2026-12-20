import { createStore } from 'zustand/vanilla'
import { z } from 'zod'
import { base64, ephemeral, sessionKey, open, seal } from '@unishare/shared/crypto'
import {
  item,
  publicKey,
  control,
  id,
  type Activity,
  type ClientMessage,
  type Participant,
  type ServerMessage,
  type TransferItem,
} from '@unishare/shared/protocol'
import { API, explain, type Guest, type Host, type Invite, type Identity } from './api.ts'
import { type DownloadBatch, destination, receiver, pipeDownload, serveFile, safeName } from './files.ts'
import { Link } from './link.ts'
import { uploadRelay, downloadRelay } from './relay.ts'

type Prompt = Extract<ServerMessage, { type: 'JOIN_REQUEST' }>
type Mode = Activity['mode']
type Job = { progress: number; speed: number; mode: Mode; status: 'active' | 'done' | 'failed' }
const packet = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('note'),
    text: z.string().max(4000),
    author: z.string().max(64).optional(),
    attachment: item.optional(),
    inline: z.base64().max(665000).optional(),
  }),
  z.object({ type: z.literal('request'), id }),
  z.object({ type: z.literal('relay'), id, secret: z.base64().length(44) }),
  z.object({ type: z.literal('failed'), id, reason: z.string().max(250) }),
])
type Packet = z.infer<typeof packet>
export type Message = Extract<Packet, { type: 'note' }> & {
  msgId: string
  from: string
  time: number
  status: 'sent' | 'delivered' | 'read'
  mine: boolean
}
type State = {
  phase: 'idle' | 'starting' | 'pending' | 'connecting' | 'active' | 'retrying'
  host: boolean
  invite?: Invite
  warning: boolean
  expiresAt: number
  prompts: Prompt[]
  peers: Participant[]
  direct: string[]
  items: TransferItem[]
  jobs: Record<string, Job>
  messages: Message[]
  typing: string
  activity: Activity[]
  error: string
  notice?: { title: string; message: string }
  drive: boolean
  chat: boolean
  unread: number
}
const fresh = (): State => ({
  phase: 'idle',
  host: false,
  warning: false,
  expiresAt: 0,
  prompts: [],
  peers: [],
  direct: [],
  items: [],
  jobs: {},
  messages: [],
  typing: '',
  activity: [],
  error: '',
  notice: undefined,
  drive: false,
  chat: false,
  unread: 0,
  invite: undefined,
})
const encoder = new TextEncoder()
const deviceName = () => {
  const ua = globalThis.navigator?.userAgent ?? ''
  const device = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(ua)?.[0] ?? 'Device'
  return device + ' · ' + (/Firefox|Edg|Chrome|Safari/.exec(ua)?.[0] ?? 'Browser')
}
async function exportKey(keys: CryptoKeyPair) {
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey)
  return publicKey.parse({ kty, crv, x, y })
}
const describe = (file: File): TransferItem =>
  item.parse({
    id: crypto.randomUUID(),
    source: 'local',
    name: safeName(file.name),
    size: file.size,
    mimeType: file.type || 'application/octet-stream',
    isFolder: false,
    addedAt: Date.now(),
  })

export class Session {
  store = createStore<State>(() => fresh())
  get state() {
    return this.store.getState()
  }
  set = this.store.setState
  api: API
  peer?: Identity
  private guestKey?: CryptoKeyPair
  private socket?: WebSocket
  private keys = new Map<string, CryptoKey>()
  private approving = new Set<string>()
  private links = new Map<string, Link>()
  private sources = new Map<string, File>()
  private attachments = new Map<string, File>()
  private controllers = new Map<string, AbortController>()
  private relays = new Map<string, { resolve: (s: string) => void; reject: (e: Error) => void }>()
  private retry = 0
  private generation = 0
  private activeTimer?: ReturnType<typeof setInterval>
  private lastAction = 0
  private typingTimer?: ReturnType<typeof setTimeout>
  private rotating?: Promise<void>
  constructor(api: API) {
    this.api = api
  }
  fail = (e: unknown) => {
    if (e instanceof Error && e.name === 'AbortError') return
    this.set({ error: explain(e) })
  }
  private emit(msg: ClientMessage) {
    if (this.socket?.readyState !== 1) throw new Error('Waiting for the session to reconnect.')
    this.socket.send(JSON.stringify(msg))
  }
  activity = () => {
    if (this.state.phase !== 'active' || Date.now() - this.lastAction < 5000) return
    this.lastAction = Date.now()
    if (this.socket?.readyState === 1)
      this.emit({ type: 'ACTIVITY_HEARTBEAT', activeTransfers: this.controllers.size })
  }
  request = <T>(path: string, body?: unknown, signal?: AbortSignal) => {
    if (!this.peer) throw new Error('Start a session first.')
    return this.api.request<T>(path, body, this.peer, { signal })
  }
  async start(options: { allowEmpty?: boolean } = {}) {
    if (this.state.phase !== 'idle') return
    if (!options.allowEmpty && !this.state.items.length) {
      this.set({ error: 'Select at least one file before starting a session.' })
      return
    }
    const gen = ++this.generation
    this.set({ phase: 'starting', host: true, error: '' })
    try {
      const host = await this.api.request<Host>('/sessions', { deviceName: deviceName() })
      if (gen !== this.generation) {
        void this.api.request('/end', {}, host).catch(() => {})
        return
      }
      this.peer = host
      this.set({ invite: host, phase: 'connecting' })
      await this.connect()
    } catch (e) {
      if (gen === this.generation) {
        this.set({ phase: 'idle' })
        this.fail(e)
      }
    }
  }
  async join(value: string) {
    if (this.state.phase !== 'idle') return
    const gen = ++this.generation
    this.set({ phase: 'starting', host: false, error: '' })
    try {
      const keys = await ephemeral()
      const pubKeyJwk = await exportKey(keys)
      const guest = await this.api.request<Guest>('/join', {
        deviceName: deviceName(),
        pubKeyJwk,
        ...(value.length === 6 ? { code: value } : { token: value }),
      })
      if (gen !== this.generation) {
        void this.api.request('/leave', {}, guest).catch(() => {})
        return
      }
      this.guestKey = keys
      this.peer = guest
      this.set({ phase: 'pending' })
      await this.connect()
    } catch (e) {
      if (gen === this.generation) {
        this.set({ phase: 'idle' })
        this.fail(e)
      }
    }
  }
  private async connect() {
    const peer = this.peer!
    const ws = await this.api.connect(peer)
    if (this.peer !== peer) {
      ws.close()
      return
    }
    this.socket = ws
    // Key exchange must finish before any queued ciphertext or ICE is processed.
    let queue = Promise.resolve()
    ws.addEventListener('message', (e) => {
      queue = queue
        .then(async () => {
          if (this.socket === ws) await this.handle(JSON.parse(e.data))
        })
        .catch(this.fail)
    })
    ws.addEventListener('close', (e) => {
      if (this.socket !== ws) return
      if (e.code === 4001 || e.code === 4000 || ++this.retry > 6) {
        this.reset(
          '',
          e.code === 4000
            ? { title: 'Session moved', message: 'Session opened on another connection.' }
            : {
                title: 'Session expired',
                message: 'This session ended or expired. Start a new session or enter a new code to reconnect.',
              },
        )
        return
      }
      for (const link of this.links.values()) link.close()
      this.links.clear()
      this.set({ phase: 'retrying', direct: [], prompts: [] })
      setTimeout(
        () => {
          if (this.socket === ws) void this.connect().catch(this.fail)
        },
        Math.min(8000, 400 * 2 ** this.retry),
      )
    })
  }
  private async handle(m: ServerMessage) {
    const self = this.peer!
    switch (m.type) {
      case 'ERROR':
        this.fail(new Error(m.error))
        break
      case 'SESSION_ENDED':
        this.reset(
          '',
          {
            denied: {
              title: 'Request declined',
              message: 'Your join request was declined or expired.',
            },
            removed: {
              title: 'Removed from session',
              message: 'You were removed from this session.',
            },
            timeout: {
              title: 'Session expired',
              message: 'Session expired after 1 minute of inactivity.',
            },
            locked: {
              title: 'Session closed',
              message: 'Session closed by an administrator.',
            },
            host_ended: {
              title: 'Session ended',
              message: 'The sender ended the session.',
            },
          }[m.reason],
        )
        break
      case 'SESSION_WARNING':
        this.set({ warning: true, expiresAt: m.expiresAt })
        break
      case 'SESSION_EXTENDED':
        this.set({ warning: false, expiresAt: m.expiresAt })
        break
      case 'PENDING':
        this.set({ phase: 'pending' })
        break
      case 'CODE_LOCKED':
        this.set({
          prompts: [],
          invite: undefined,
          error: 'Invite locked after five failures. Generate a new code.',
        })
        break
      case 'JOIN_CANCELLED':
        this.set((s) => ({ prompts: s.prompts.filter((p) => p.peerId !== m.peerId) }))
        this.approving.delete(m.peerId)
        this.keys.delete(m.peerId)
        break
      case 'JOIN_REQUEST':
        this.set((s) => ({ prompts: [...s.prompts.filter((p) => p.peerId !== m.peerId), m] }))
        setTimeout(() => this.set((s) => ({ prompts: s.prompts.filter((p) => p !== m) })), 90000)
        break
      case 'HOST_DECISION': {
        const guest = self as Guest
        if (m.approved && m.hostPubKeyJwk && this.guestKey) {
          const key = await sessionKey(
            this.guestKey.privateKey,
            m.hostPubKeyJwk,
            guest.binding,
            self.sessionId,
            self.peerId,
          )
          if (this.peer === self) this.keys.set(guest.hostId, key)
        }
        break
      }
      case 'SESSION_STATE': {
        const initial = this.state.phase !== 'active'
        this.retry = 0
        this.set({ phase: 'active', peers: m.peers, activity: m.activity, expiresAt: m.expiresAt })
        if (!this.activeTimer)
          this.activeTimer = setInterval(() => {
            if (this.controllers.size) this.activity()
          }, 10000)
        if (initial && this.state.host && this.state.items.length) this.publish(this.state.items)
        for (const id of this.keys.keys()) {
          if (m.peers.some((p) => p.peerId === id)) {
            this.approving.delete(id)
            continue
          }
          if (!this.approving.has(id)) {
            this.keys.delete(id)
            for (const [key, task] of this.controllers) if (key.endsWith(':' + id)) task.abort()
          }
        }
        for (const [id, link] of this.links) {
          const other = m.peers.find((p) => p.peerId === id)
          if (!other?.online || initial) {
            this.links.delete(id)
            link.close()
            this.markDirect(id, false)
          }
          if (!other) this.keys.delete(id)
        }
        for (const peer of m.peers) {
          if (peer.online && this.keys.has(peer.peerId) && !this.links.has(peer.peerId)) {
            try {
              await this.createLink(peer.peerId)
            } catch {
              this.markDirect(peer.peerId, false)
            }
          }
        }
        break
      }
      case 'TRANSFER_LIST_SYNC':
        if (!this.state.host) {
          for (const f of this.state.items) if (!m.items.some((i) => i.id === f.id)) this.cancel(f.id)
          this.set({ items: m.items })
        }
        break
      case 'WEBRTC_SIGNAL': {
        if (!this.keys.has(m.fromPeerId)) return
        if (
          'type' in m.payload &&
          m.payload.type === 'offer' &&
          !this.state.host &&
          this.links.get(m.fromPeerId)?.pc.remoteDescription
        ) {
          this.links.get(m.fromPeerId)?.close()
          this.links.delete(m.fromPeerId)
          await this.createLink(m.fromPeerId)
        }
        await this.links.get(m.fromPeerId)?.apply(m.payload)
        break
      }
      case 'DOWNLOAD':
        this.set((s) => ({ activity: [...s.activity, m].slice(-50) }))
        break
      case 'CHAT_FALLBACK': {
        const key = this.keys.get(m.fromPeerId)
        if (!key) return
        const data = await open(key, m, [self.sessionId, m.fromPeerId, self.peerId, m.msgId].join(':'))
        if (this.peer === self)
          await this.receive(m.fromPeerId, m.msgId, JSON.parse(new TextDecoder().decode(data)))
        break
      }
      case 'CHAT_RECEIPT':
        this.set((s) => ({
          messages: s.messages.map((x) =>
            x.msgId === m.msgId && x.mine && x.status !== 'read' ? { ...x, status: m.status } : x,
          ),
        }))
        break
      case 'TYPING':
        clearTimeout(this.typingTimer)
        this.set({ typing: m.typing ? this.name(m.fromPeerId) : '' })
        this.typingTimer = setTimeout(() => this.set({ typing: '' }), 2500)
        break
    }
  }
  async decide(prompt: Prompt, approved: boolean) {
    if (!this.state.prompts.includes(prompt) || this.approving.has(prompt.peerId)) return
    let hostPubKeyJwk
    if (approved) {
      const keys = await ephemeral()
      const self = this.peer!
      const key = await sessionKey(
        keys.privateKey,
        prompt.pubKeyJwk,
        prompt.binding,
        self.sessionId,
        prompt.peerId,
      )
      hostPubKeyJwk = await exportKey(keys)
      if (this.peer !== self || !this.state.prompts.includes(prompt)) return
      this.approving.add(prompt.peerId)
      this.keys.set(prompt.peerId, key)
    }
    this.emit({ type: 'HOST_DECISION', peerId: prompt.peerId, approved, hostPubKeyJwk })
    this.set((s) => ({ prompts: s.prompts.filter((p) => p.peerId !== prompt.peerId) }))
  }
  kick(peerId: string) {
    this.emit({ type: 'KICK', peerId })
    this.keys.delete(peerId)
    this.links.get(peerId)?.close()
    this.links.delete(peerId)
  }
  extend() {
    if (this.socket?.readyState === 1) this.emit({ type: 'EXTEND_SESSION' })
    else this.fail(new Error('Waiting for the session to reconnect.'))
  }
  rotate() {
    if (this.rotating) return this.rotating
    const self = this.peer
    const task = this.request<Invite>('/code', {})
      .then((invite) => {
        if (this.peer === self) this.set({ invite, prompts: [], error: '' })
      })
      .finally(() => {
        if (this.rotating === task) this.rotating = undefined
      })
    this.rotating = task
    return task
  }
  get hostId() {
    return this.state.peers.find((p) => p.role === 'host')?.peerId ?? ''
  }
  name(id: string) {
    return this.state.peers.find((p) => p.peerId === id)?.deviceName ?? 'Guest'
  }
  private markDirect(id: string, online: boolean) {
    this.set((s) => ({ direct: [...s.direct.filter((v) => v !== id), ...(online ? [id] : [])] }))
  }
  private async createLink(id: string) {
    if (typeof RTCPeerConnection === 'undefined') return
    const self = this.peer
    const { iceServers } = await this.request<{ iceServers: RTCIceServer[] }>('/ice').catch(() => ({
      iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    }))
    if (self !== this.peer || !this.keys.has(id)) return
    const link = new Link(
      iceServers,
      this.state.host,
      (payload) => {
        if (this.links.get(id) === link && this.socket?.readyState === 1)
          this.emit({ type: 'WEBRTC_SIGNAL', toPeerId: id, payload })
      },
      {
        status: (online) => {
          if (this.links.get(id) === link) this.markDirect(id, online)
        },
        receive: (text) => {
          try {
            const { msgId, data } = JSON.parse(text)
            if (this.links.get(id) === link) void this.receive(id, msgId, data).catch(this.fail)
          } catch {
            this.fail(new Error('Invalid peer message.'))
          }
        },
        file: (dc) =>
          serveFile(
            dc,
            (f) =>
              this.links.get(id) === link ? (this.sources.get(f) ?? this.attachments.get(f)) : undefined,
            (f) => this.job(f, 'direct', id),
          ),
      },
    )
    this.links.set(id, link)
    if (this.state.host) await link.offer()
  }
  private publish(items: TransferItem[]) {
    const message = control.parse({ type: 'TRANSFER_LIST_SYNC', items })
    if (encoder.encode(JSON.stringify(message)).length > 65536)
      throw new Error('Too many files. Share a smaller batch.')
    if (this.state.phase === 'active') this.emit(message)
    this.set({ items })
  }
  async add(files: File[]) {
    if (!files.length) return
    if (!this.state.host && this.state.phase !== 'idle')
      throw new Error('Only the sender can change the transfer list.')
    if (files.length + this.state.items.length > 200) throw new Error('Share up to 200 files at a time.')
    const items = files.map(describe)
    this.publish([...this.state.items, ...items])
    items.forEach((f, i) => this.sources.set(f.id, files[i]))
    this.set({ host: true })
    if (this.state.phase === 'idle') await this.start()
  }
  addDrive(items: TransferItem[]) {
    const next = [...this.state.items]
    for (const f of items) if (!next.some((i) => i.id === f.id)) next.push(f)
    this.publish(next)
  }
  remove(id: string) {
    this.publish(this.state.items.filter((i) => i.id !== id))
    this.cancel(id)
    this.sources.delete(id)
  }
  private job(id: string, mode: Mode, peerId = '') {
    const key = id + ':' + peerId
    this.controllers.get(key)?.abort()
    const controller = new AbortController()
    this.controllers.set(key, controller)
    const start = Date.now()
    let last = 0,
      total = 0
    const update = (status: Job['status']) => {
      const speed = (total * 1000) / Math.max(Date.now() - start, 1)
      this.set((s) => ({ jobs: { ...s.jobs, [id]: { status, mode, speed, progress: total } } }))
    }
    update('active')
    this.activity()
    return {
      signal: controller.signal,
      progress: (n: number) => {
        total = n
        if (!controller.signal.aborted && Date.now() - last > 120) {
          last = Date.now()
          update('active')
        }
      },
      mode: (m: Mode) => {
        mode = m
        update('active')
      },
      finish: (ok: boolean) => {
        if (this.controllers.get(key) === controller) {
          this.controllers.delete(key)
          update(ok ? 'done' : 'failed')
        }
      },
    }
  }
  cancel(id: string) {
    for (const [k, c] of this.controllers) if (k.startsWith(id + ':')) c.abort()
  }
  private async deliver(to: string, data: Packet, msgId: string = crypto.randomUUID()) {
    const self = this.peer
    const key = this.keys.get(to)
    if (!key || !self) throw new Error('Wait for approval before sending.')
    const dc = this.links.get(to)?.chat
    const text = JSON.stringify({ data, msgId })
    if (data.type === 'note' && dc?.readyState === 'open' && encoder.encode(text).length < 16_384) {
      dc.send(text)
      this.activity()
      return
    }
    const context = [self.sessionId, self.peerId, to, msgId].join(':')
    const box = await seal(key, encoder.encode(JSON.stringify(data)), context)
    if (this.peer === self) this.emit({ type: 'CHAT_FALLBACK', toPeerId: to, msgId, ...box })
  }
  private recipients() {
    return this.state.peers.filter((p) => this.keys.has(p.peerId)).map((p) => p.peerId)
  }
  private async receive(from: string, msgId: string, data: unknown) {
    id.parse(msgId)
    const parsed = packet.parse(data)
    if (parsed.type === 'note') {
      if (this.state.messages.some((m) => m.msgId === msgId && m.from === from)) return
      const author = this.state.host ? this.name(from) : (parsed.author ?? this.name(from))
      const message: Message = {
        ...parsed,
        author,
        from,
        mine: false,
        status: 'delivered',
        msgId,
        time: Date.now(),
      }
      this.set((s) => ({
        messages: [...s.messages, message].slice(-150),
        unread: s.chat ? 0 : s.unread + 1,
        typing: '',
      }))
      this.receipt(message, this.state.chat ? 'read' : 'delivered')
      if (this.state.host && (!parsed.attachment || parsed.inline !== undefined)) {
        await Promise.all(
          this.recipients()
            .filter((p) => p !== from)
            .map((to) => this.deliver(to, { ...parsed, author }, msgId)),
        )
      }
    } else if (parsed.type === 'request' && this.state.host) {
      const file = this.sources.get(parsed.id)
      if (!file || this.state.jobs[parsed.id]?.status === 'active') {
        await this.deliver(from, { type: 'failed', id: parsed.id, reason: 'File unavailable or busy.' })
        return
      }
      const job = this.job(parsed.id, 'b2', from)
      void uploadRelay(this.request, file, parsed.id, job.progress, job.signal)
        .then((secret) => this.deliver(from, { type: 'relay', id: parsed.id, secret }))
        .then(() => job.finish(true))
        .catch((e) => {
          job.finish(false)
          this.fail(e)
          void this.deliver(from, {
            type: 'failed',
            id: parsed.id,
            reason: explain(e).slice(0, 250),
          }).catch(() => {})
        })
    } else if (from === this.hostId) {
      if (parsed.type === 'relay') this.relays.get(parsed.id)?.resolve(parsed.secret)
      if (parsed.type === 'failed') this.relays.get(parsed.id)?.reject(new Error(parsed.reason))
    }
  }
  async note(text: string, file?: File) {
    const peers = this.recipients()
    if (!peers.length) throw new Error('Connect a device to start chatting.')
    const attachment = file ? describe(file) : undefined
    let inline: string | undefined
    if (file && attachment) {
      if (file.size <= 365 * 1024) inline = base64(new Uint8Array(await file.arrayBuffer()))
      else {
        if (peers.some((p) => !this.state.direct.includes(p)))
          throw new Error('Large attachments require a direct connection.')
        this.attachments.set(attachment.id, file)
      }
    }
    const msgId = crypto.randomUUID()
    const data: Packet = { type: 'note', text, attachment, inline }
    const message: Message = {
      ...data,
      time: Date.now(),
      mine: true,
      from: this.peer!.peerId,
      msgId,
      status: 'sent',
    }
    this.set((s) => ({ messages: [...s.messages, message].slice(-150) }))
    try {
      await Promise.all(peers.map((p) => this.deliver(p, data, msgId)))
    } catch (e) {
      this.set((s) => ({ messages: s.messages.filter((m) => m !== message) }))
      throw e
    }
  }
  typing() {
    for (const toPeerId of this.recipients())
      if (
        this.state.peers.some((p) => p.peerId === toPeerId && p.online) &&
        this.socket?.readyState === 1
      )
        this.emit({ type: 'TYPING', toPeerId, typing: true })
  }
  private receipt(m: Message, status: 'delivered' | 'read') {
    if (this.socket?.readyState === 1)
      this.emit({ type: 'CHAT_RECEIPT', toPeerId: m.from, msgId: m.msgId, status })
  }
  showChat(open: boolean) {
    if (open && this.state.unread) {
      for (const m of this.state.messages.filter((m) => !m.mine).slice(-Math.min(25, this.state.unread)))
        this.receipt(m, 'read')
    }
    this.set({ chat: open, unread: 0 })
  }
  async download(file: TransferItem, from = this.hostId, attachment = false, batch?: DownloadBatch) {
    if (this.state.jobs[file.id]?.status === 'active') return
    const self = this.peer
    const sink = await destination(file, batch)
    if (!self || self !== this.peer) {
      await sink.abort()
      return
    }
    let mode: Mode = file.source === 'gdrive' && !attachment ? 'drive' : 'direct'
    const job = this.job(file.id, mode)
    const report = (status: Activity['status']) => {
      if (!attachment && this.socket?.readyState === 1)
        this.emit({ type: 'DOWNLOAD', mode, status, itemId: file.id })
    }
    try {
      if (mode === 'drive') {
        report('started')
        const res = await this.api.response('/drive/download/' + file.id, undefined, self, {
          signal: job.signal,
        })
        await pipeDownload(res, sink, job.progress, job.signal)
      } else {
        // Approval can arrive several seconds before ICE selection finishes.
        const deadline = Date.now() + 8500
        while (
          Date.now() < deadline &&
          typeof RTCPeerConnection !== 'undefined' &&
          this.state.peers.some((p) => p.peerId === from && p.online)
        ) {
          const link = this.links.get(from)
          if (link?.chat?.readyState === 'open' || link?.pc.connectionState === 'failed') break
          job.signal.throwIfAborted()
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        job.signal.throwIfAborted()
        const accept = receiver(sink, file, job.progress)
        let complete = false
        for (let n = 0; n < 2 && !complete; n++) {
          const link = this.links.get(from)
          if (!link || link.chat?.readyState !== 'open') break
          mode = await link.mode().catch(() => 'direct' as const)
          job.mode(mode)
          report('started')
          try {
            await accept(link.pc.createDataChannel('file-' + file.id, { ordered: true }), job.signal)
            complete = true
          } catch (e) {
            if (job.signal.aborted || explain(e).includes('integrity') || attachment) throw e
          }
        }
        if (!complete) {
          if (attachment) throw new Error('Wait for a direct connection to download this attachment.')
          if (!this.state.peers.find((p) => p.peerId === from)?.online)
            throw new Error('The sender is offline.')
          // The direct prefix has no verified digest yet. Start a clean authenticated stream.
          if (sink.length) await sink.restart()
          mode = 'b2'
          job.mode(mode)
          report('started')
          const secret = await new Promise<string>((resolve, reject) => {
            const timeout = setTimeout(() => {
              stop()
              reject(new Error('Relay timed out. Try again.'))
            }, 15 * 60_000)
            const stop = () => {
              clearTimeout(timeout)
              this.relays.delete(file.id)
            }
            this.relays.set(file.id, {
              resolve: (s) => {
                stop()
                resolve(s)
              },
              reject: (e) => {
                stop()
                reject(e)
              },
            })
            job.signal.addEventListener(
              'abort',
              () => {
                stop()
                reject(new Error('Cancelled'))
              },
              { once: true },
            )
            void this.deliver(from, { type: 'request', id: file.id }).catch((e) => {
              stop()
              reject(e)
            })
          })
          await downloadRelay(this.request, file, secret, sink, job.progress, job.signal)
        }
      }
      job.signal.throwIfAborted()
      await sink.finish()
      if (mode === 'b2') void this.request('/relay/' + file.id + '/done', {}).catch(this.fail)
      report('completed')
      job.finish(true)
    } catch (e) {
      await sink.abort()
      job.finish(false)
      if (self === this.peer) report('failed')
      if (!job.signal.aborted) throw e
    }
  }
  async leave() {
    const self = this.peer
    if (self) await this.request(this.state.host ? '/end' : '/leave', {})
    if (!this.peer || self === this.peer) this.reset()
  }
  reset(error = '', notice?: { title: string; message: string }) {
    ++this.generation
    const socket = this.socket
    this.socket = undefined
    this.peer = undefined
    this.guestKey = undefined
    this.retry = 0
    this.rotating = undefined
    socket?.close()
    clearInterval(this.activeTimer)
    this.activeTimer = undefined
    clearTimeout(this.typingTimer)
    for (const controller of this.controllers.values()) controller.abort()
    for (const link of this.links.values()) link.close()
    this.approving.clear()
    this.controllers.clear()
    this.links.clear()
    this.sources.clear()
    this.attachments.clear()
    this.keys.clear()
    this.relays.clear()
    this.set({ ...fresh(), error, notice }, true)
  }
}
