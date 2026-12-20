import assert from 'node:assert/strict'
import test from 'node:test'
import { CHUNK, FRAME_OVERHEAD, RTC_CHUNK } from '@unishare/shared/constants'
import { receiver, serveFile, safeName } from '../src/files.ts'
import { downloadRelay, uploadRelay } from '../src/relay.ts'

const id = 'test'
const item = (size: number) => ({
  id,
  size,
  source: 'local' as const,
  name: 'data.bin',
  mimeType: 'application/octet-stream',
  addedAt: 0,
  isFolder: false,
})
const signal = new AbortController().signal
const ignore = () => {}
function output() {
  const data: Buffer[] = []
  return {
    get length() {
      return data.reduce((n, p) => n + p.length, 0)
    },
    async write(bytes: Uint8Array) {
      data.push(Buffer.from(bytes))
    },
    async restart() {
      data.length = 0
    },
    async abort() {},
    async finish() {},
    bytes() {
      return Buffer.concat(data)
    },
  }
}

test('encrypted relay round-trips streamed multipart data and rejects altered or truncated frames', async (t) => {
  const original = Buffer.alloc(CHUNK + 97, 0x47)
  const file = new File([original], 'data.bin')
  const parts: Buffer[] = []
  const calls: object[] = []
  let wire: Buffer
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, 'omit')
    if (init.method === 'PUT') {
      parts.push(Buffer.from(init.body as Uint8Array))
      return new Response(null, { headers: { etag: '"part-' + parts.length + '"' } })
    }
    return new Response(
      new ReadableStream({
        start(c) {
          // Split inside an IV and across the first authentication tag.
          for (let i = 0; i < wire.length; i += 8191) c.enqueue(wire.subarray(i, i + 8191))
          c.close()
        },
      }),
    )
  })
  const call = async <T>(path: string, body: object) => {
    calls.push(body)
    switch (path) {
      case '/relay/test/start':
        return { parts: 2 } as T
      case '/relay/test/part':
        return { url: 'https://storage.test/put' } as T
      case '/relay/test/complete':
        assert.deepEqual(body, { etags: ['"part-1"', '"part-2"'] })
        return {} as T
      case '/relay/test/download':
        return { url: 'https://storage.test/get', parts: 2 } as T
      default:
        throw Error(path)
    }
  }
  const progress: number[] = []
  const key = await uploadRelay(call, file, id, (n) => progress.push(n), signal)
  assert.deepEqual(progress, [CHUNK, file.size])
  assert.equal(JSON.stringify(calls).includes(key), false)
  assert.deepEqual(
    parts.map((p) => p.length),
    [CHUNK + FRAME_OVERHEAD, 97 + FRAME_OVERHEAD],
  )
  wire = Buffer.concat(parts)
  assert.equal(wire.includes(original.subarray(0, 64)), false)
  const get = (sink = output()) => downloadRelay(call, item(file.size), key, sink, ignore, signal)
  const sink = output()
  await get(sink)
  assert.deepEqual(sink.bytes(), original)
  wire[42] ^= 1
  await assert.rejects(get(), { name: 'OperationError' })
  wire[42] ^= 1
  wire = wire.subarray(0, -1)
  await assert.rejects(get(), /incomplete/)
})

test('relay cleans up the upload when the bucket omits the part ETag', async (t) => {
  const paths: string[] = []
  const call = async <T>(path: string) => {
    paths.push(path)
    return { parts: 1, url: 'https://storage.test/part' } as T
  }
  t.mock.method(globalThis, 'fetch', async () => new Response(null))
  await assert.rejects(uploadRelay(call, new File(['a'], 'a'), id, ignore, signal), /CORS/)
  assert.equal(paths.at(-1), '/relay/test/done')
})

class Channel extends EventTarget {
  label = 'file-test'
  readyState = 'open'
  bufferedAmount = 0
  other!: Channel
  onopen?: () => void
  onclose?: () => void
  onmessage?: (event: { data: unknown }) => void
  send(data: unknown) {
    queueMicrotask(() => this.other.onmessage?.({ data }))
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.onclose?.()
    this.other.close()
  }
}

test('WebRTC retries from the written offset and verifies the whole file', async () => {
  const bytes = Buffer.alloc(RTC_CHUNK * 140 + 3, 7)
  const source = new File([bytes], 'data.bin')
  const sink = output()
  const accept = receiver(sink, item(source.size), ignore)
  async function run(mode: 'disconnect' | 'resume' | 'tamper') {
    const a = new Channel(),
      b = new Channel()
    a.other = b
    b.other = a
    let frames = 0
    const deliver = a.send.bind(a)
    a.send = (data) => {
      if (data instanceof ArrayBuffer) {
        if (++frames === 4 && mode === 'disconnect') {
          a.close()
          return
        }
        if (mode === 'tamper') new Uint8Array(data)[0] ^= 1
      }
      deliver(data)
    }
    serveFile(
      a as unknown as RTCDataChannel,
      () => source,
      () => ({ signal, progress: ignore, finish: ignore }),
    )
    const request = mode === 'tamper' ? receiver(output(), item(source.size), ignore) : accept
    const done = request(b as unknown as RTCDataChannel, signal)
    b.onopen!()
    await done
    return frames
  }
  await assert.rejects(run('disconnect'), /interrupted/)
  assert.equal(sink.length, RTC_CHUNK * 3)
  assert.equal(await run('resume'), 138)
  assert.deepEqual(sink.bytes(), bytes)
  await assert.rejects(run('tamper'), /integrity/)
})

test('download names cannot specify a path or override text direction', () => {
  assert.equal(safeName('../test\u202e.txt'), '_test_.txt')
  assert.equal(safeName('..'), 'download')
})
