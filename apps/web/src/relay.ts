import { CHUNK, FRAME_OVERHEAD } from '@unishare/shared/constants'
import { base64, bytes, encryptChunk, decryptChunk } from '@unishare/shared/crypto'
import type { TransferItem } from '@unishare/shared/protocol'
import type { Destination, Progress } from './files.ts'

export type RelayCall = <T>(path: string, body: object, signal?: AbortSignal) => Promise<T>
export async function uploadRelay(
  call: RelayCall,
  file: File,
  id: string,
  progress: Progress,
  signal: AbortSignal,
) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ])
  const path = '/relay/' + id + '/'
  const { parts } = await call<{ parts: number }>(path + 'start', {}, signal)
  try {
    const etags: string[] = []
    for (let i = 0; i < parts; i++) {
      signal.throwIfAborted()
      const plain = new Uint8Array(await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer())
      const frame = await encryptChunk(key, plain, id, i, i === parts - 1)
      const { url } = await call<{ url: string }>(path + 'part', { part: i + 1 }, signal)
      const res = await fetch(url, { method: 'PUT', body: frame, signal, credentials: 'omit' })
      const etag = res.headers.get('ETag')
      if (!res.ok || !etag) throw new Error('Relay upload failed. Check the bucket’s CORS settings.')
      etags.push(etag)
      progress(Math.min(file.size, (i + 1) * CHUNK))
    }
    await call(path + 'complete', { etags }, signal)
    return base64(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
  } catch (e) {
    void call(path + 'done', {}).catch(() => {})
    throw e
  }
}
export async function downloadRelay(
  call: RelayCall,
  item: TransferItem,
  secret: string,
  sink: Destination,
  progress: Progress,
  signal: AbortSignal,
) {
  const key = await crypto.subtle.importKey('raw', bytes(secret), 'AES-GCM', false, ['decrypt'])
  const path = '/relay/' + item.id + '/'
  const { url, parts } = await call<{ url: string; parts: number }>(path + 'download', {}, signal)
  if (parts !== Math.max(1, Math.ceil(item.size / CHUNK))) throw new Error('Unexpected relay length.')
  const response = await fetch(url, { signal, credentials: 'omit' })
  if (!response.ok || !response.body) throw new Error('Relay download failed.')
  const reader = response.body.getReader()
  const frame = new Uint8Array(CHUNK + FRAME_OVERHEAD)
  let filled = 0,
    index = 0,
    offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      let pos = 0
      while (pos < value.byteLength) {
        if (index >= parts) throw new Error('Unexpected relay data.')
        const limit = Math.min(CHUNK, item.size - offset) + FRAME_OVERHEAD
        const take = Math.min(limit - filled, value.byteLength - pos)
        frame.set(value.subarray(pos, pos + take), filled)
        pos += take
        filled += take
        if (filled === limit) {
          const plaintext = new Uint8Array(
            await decryptChunk(key, frame.subarray(0, limit), item.id, index, index === parts - 1),
          )
          await sink.write(plaintext)
          progress(sink.length)
          offset += plaintext.length
          index++
          filled = 0
        }
      }
    }
    if (index !== parts || filled || sink.length !== item.size)
      throw new Error('The relay file was incomplete.')
  } catch (e) {
    await reader.cancel().catch(() => {})
    throw e
  } finally {
    reader.releaseLock()
  }
}
