// Browser-side key material. Only public keys, IVs and ciphertext cross the API.
const utf8 = new TextEncoder()
export function base64(data: Uint8Array) {
  let s = ''
  for (let i = 0; i < data.length; i += 16384) s += String.fromCharCode(...data.subarray(i, i + 16384))
  return btoa(s)
}
export function bytes(value: string) {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
}
export function ephemeral() {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ]) as Promise<CryptoKeyPair>
}
export async function sessionKey(
  privateKey: CryptoKey,
  remote: JsonWebKey,
  binding: string,
  sessionId: string,
  guestId: string,
) {
  const pub = await crypto.subtle.importKey(
    'jwk',
    remote,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const agreement = { name: 'ECDH', public: pub }
  const bits = await crypto.subtle.deriveBits(agreement, privateKey, 256)
  const seed = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: bytes(binding),
      info: utf8.encode('unishare/v1/' + sessionId + '/' + guestId),
    },
    seed,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
export async function seal(key: CryptoKey, data: Uint8Array<ArrayBuffer>, context: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(context) },
    key,
    data,
  )
  return { ivB64: base64(iv), ciphertextB64: base64(new Uint8Array(ciphertext)) }
}
export function open(key: CryptoKey, box: { ivB64: string; ciphertextB64: string }, context: string) {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes(box.ivB64), additionalData: utf8.encode(context) },
    key,
    bytes(box.ciphertextB64),
  )
}
export async function encryptChunk(
  key: CryptoKey,
  data: Uint8Array<ArrayBuffer>,
  fileId: string,
  index: number,
  final: boolean,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode([fileId, index, final].join(':')) },
    key,
    data,
  )
  const part = new Uint8Array(12 + ciphertext.byteLength)
  part.set(iv)
  part.set(new Uint8Array(ciphertext), 12)
  return part
}
export function decryptChunk(
  key: CryptoKey,
  part: Uint8Array<ArrayBuffer>,
  fileId: string,
  index: number,
  final: boolean,
) {
  return crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: part.subarray(0, 12),
      additionalData: utf8.encode([fileId, index, final].join(':')),
    },
    key,
    part.subarray(12),
  )
}
