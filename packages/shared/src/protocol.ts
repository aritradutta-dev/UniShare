import { z } from 'zod'
export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
export const secret = z.string().regex(/^[\w-]{43}$/)
export const deviceName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\x00-\x1f\x7f]+$/)
export const publicKey = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: secret,
  y: secret,
  ext: z.literal(true).optional(),
  key_ops: z.array(z.never()).optional(),
})
export const join = z
  .strictObject({
    code: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
    token: secret.optional(),
    deviceName,
    pubKeyJwk: publicKey,
  })
  .refine((v) => !!v.code !== !!v.token)
export const item = z.strictObject({
  id,
  source: z.enum(['local', 'gdrive', 'mega']),
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\\x00-\x1f\x7f]+$/)
    .refine((s) => s !== '.' && s !== '..'),
  size: z.int().nonnegative(),
  mimeType: z
    .string()
    .max(200)
    .regex(/^[\x20-\x7e]*$/),
  isFolder: z.boolean(),
  addedAt: z.int().nonnegative(),
})
export type TransferItem = z.infer<typeof item>
const signal = z.union([
  z.strictObject({
    type: z.enum(['offer', 'answer', 'pranswer', 'rollback']),
    sdp: z.string().max(60_000).optional(),
  }),
  z.strictObject({
    candidate: z.string().max(4096),
    sdpMid: z.string().max(128).nullish(),
    sdpMLineIndex: z.int().nonnegative().nullish(),
    usernameFragment: z.string().max(512).nullish(),
  }),
])
const route = { toPeerId: id, fromPeerId: id.optional() }
export const control = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('HOST_DECISION'),
    peerId: id,
    approved: z.boolean(),
    hostPubKeyJwk: publicKey.optional(),
  }),
  z.strictObject({ type: z.literal('KICK'), peerId: id }),
  z.strictObject({ type: z.literal('END_SESSION') }),
  z.strictObject({ type: z.literal('TRANSFER_LIST_SYNC'), items: z.array(item).max(200) }),
  z.strictObject({ type: z.literal('WEBRTC_SIGNAL'), ...route, payload: signal }),
  z.strictObject({
    type: z.literal('CHAT_FALLBACK'),
    ...route,
    msgId: id,
    ivB64: z.base64().length(16),
    ciphertextB64: z.base64().min(24).max(720_000),
    ts: z.int().optional(),
  }),
  z.strictObject({
    type: z.literal('CHAT_RECEIPT'),
    ...route,
    msgId: id,
    status: z.enum(['delivered', 'read']),
  }),
  z.strictObject({ type: z.literal('TYPING'), ...route, typing: z.boolean() }),
  z.strictObject({ type: z.literal('ACTIVITY_HEARTBEAT'), activeTransfers: z.int().min(0).max(200) }),
  z.strictObject({ type: z.literal('EXTEND_SESSION') }),
  z.strictObject({
    type: z.literal('DOWNLOAD'),
    itemId: id,
    mode: z.enum(['direct', 'turn', 'b2', 'drive']),
    status: z.enum(['started', 'completed', 'failed']),
  }),
])
export type ClientMessage = z.infer<typeof control>
export type PublicKey = z.infer<typeof publicKey>
export type Participant = { peerId: string; deviceName: string; role: 'host' | 'guest'; online: boolean }
export type Activity = Extract<ClientMessage, { type: 'DOWNLOAD' }> & { peerId: string; ts: number }
export type ServerMessage =
  | Extract<ClientMessage, { type: 'TRANSFER_LIST_SYNC' | 'HOST_DECISION' }>
  | (Extract<ClientMessage, { type: 'WEBRTC_SIGNAL' | 'CHAT_FALLBACK' | 'CHAT_RECEIPT' | 'TYPING' }> & {
      fromPeerId: string
      ts: number
    })
  | Activity
  | { type: 'JOIN_CANCELLED'; peerId: string }
  | { type: 'JOIN_REQUEST'; peerId: string; deviceName: string; pubKeyJwk: PublicKey; binding: string }
  | {
      type: 'SESSION_STATE'
      self: string
      peers: Participant[]
      activity: Activity[]
      expiresAt: number
    }
  | { type: 'SESSION_WARNING' | 'SESSION_EXTENDED'; expiresAt: number }
  | { type: 'SESSION_ENDED'; reason: 'timeout' | 'host_ended' | 'locked' | 'removed' | 'denied' }
  | { type: 'PENDING' | 'CODE_LOCKED' }
  | { type: 'ERROR'; error: string }
export type ControlMessage = ClientMessage | ServerMessage
export const fileRequest = z.strictObject({
  type: z.literal('FILE_REQ'),
  itemId: id,
  resumeOffset: z.int().nonnegative(),
})
