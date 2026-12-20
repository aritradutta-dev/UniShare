import { Link } from '../src/link.ts'
import { receiver, serveFile } from '../src/files.ts'
import type { TransferItem } from '@unishare/shared/protocol'

async function test() {
  const expected = new Uint8Array(3 * 1024 * 1024 + 39)
  for (let i = 0; i < expected.length; i++) expected[i] = (i * 63) % 251
  const source = new File([expected], 'test.bin')
  const file: TransferItem = {
    name: source.name,
    id: 'test',
    source: 'local',
    mimeType: 'application/octet-stream',
    isFolder: false,
    addedAt: 0,
    size: source.size,
  }
  let received = 0,
    finished = false,
    message = ''
  const abort = new AbortController()
  const output = document.getElementById('out')!
  const info = (text: string) => {
    output.textContent += '\n' + text
  }
  const error = (e: unknown) => info('ERROR: ' + String(e))
  let first: Link, second: Link
  const sink = {
    get length() {
      return received
    },
    async write(chunk: Uint8Array) {
      for (let i = 0; i < chunk.length; i++)
        if (chunk[i] !== expected[received + i]) throw new Error('Data mismatch')
      received += chunk.length
    },
    async abort() {},
    async finish() {},
    async restart() {
      received = 0
    },
  }
  const events = {
    file: (dc: RTCDataChannel) =>
      serveFile(
        dc,
        (id) => (id === file.id ? source : undefined),
        () => ({
          signal: abort.signal,
          progress: () => {},
          finish: (ok) => {
            finished = ok
          },
        }),
      ),
    status: () => {},
    receive: (data: string) => {
      message = data
    },
  }
  first = new Link(
    [],
    true,
    (p) => {
      void second.apply(p).catch(error)
    },
    events,
  )
  second = new Link(
    [],
    false,
    (p) => {
      void first.apply(p).catch(error)
    },
    events,
  )
  try {
    await first.offer()
    info('Offer sent')
    const deadline = Date.now() + 12000
    while (first.chat?.readyState !== 'open' || second.chat?.readyState !== 'open') {
      if (Date.now() >= deadline)
        throw new Error('No connection ' + first.pc.connectionState + '/' + second.pc.connectionState)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    info('Direct chat channel open')
    first.chat.send('test')
    await receiver(sink, file, () => {})(
      second.pc.createDataChannel('file-test', { ordered: true }),
      abort.signal,
    )
    if (received !== expected.length || message !== 'test' || !finished)
      throw new Error('Transfer incomplete')
    info('PASS: chat + ' + received + ' verified bytes over WebRTC')
  } finally {
    first.close()
    second.close()
  }
}
test().catch((e) => (document.getElementById('out')!.textContent += '\nERROR: ' + e.message))
