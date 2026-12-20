import { Session } from '../src/session.ts'
import { API, type Identity } from '../src/api.ts'
import app from '../../worker/src/index.ts'

export async function exerciseClient(env: any) {
  class WorkerAPI extends API {
    constructor() {
      super('https://api.test')
      this.fetch = async (input, options) => {
        const request = new Request(input, options)
        request.headers.set('origin', env.APP_ORIGIN)
        return app.fetch(request, env)
      }
    }
    async connect(peer: Identity) {
      const { webSocket } = await this.fetch(this.base + '/sessions/' + peer.sessionId + '/ws', {
        headers: {
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': 'unishare, auth.' + peer.credential,
        },
      })
      if (!webSocket) throw new Error('Frontend socket upgrade failed')
      webSocket.accept()
      return webSocket
    }
  }
  const host = new Session(new WorkerAPI()),
    guest = new Session(new WorkerAPI())
  async function wait(what: string, predicate: () => boolean) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return
      if (host.state.error || guest.state.error) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(what + ' failed: ' + host.state.error + ' / ' + guest.state.error)
  }
  try {
    await host.add([new File(['hello'], 'greeting.txt', { type: 'text/plain' })])
    await wait('host create', () => host.state.phase === 'active')
    await guest.join(host.state.invite!.code)
    await wait('join request', () => host.state.prompts.length === 1)
    if (guest.state.items.length) throw new Error('guest saw unapproved data')
    await host.decide(host.state.prompts[0], true)
    await wait('sync', () => guest.state.items[0]?.name === 'greeting.txt')
    await guest.note('Can you read this?')
    await wait('decrypt', () => host.state.messages[0]?.text === 'Can you read this?')
    host.showChat(true)
    await wait('receipt', () => guest.state.messages[0].status === 'read')
    await host.note('Yes!', new File(['bytes'], 'test.txt'))
    await wait('attachment', () => guest.state.messages[1]?.inline === btoa('bytes'))
    const largest = new File([new Uint8Array(365 * 1024)], 'inline.bin')
    await host.note('x'.repeat(4000), largest)
    await wait(
      'inline attachment limit',
      () => guest.state.messages[2]?.attachment?.size === largest.size,
    )
    host.remove(host.state.items[0].id)
    await wait('remove', () => guest.state.items.length === 0)
    await guest.leave()
    await wait('guest leave', () => host.state.peers.length === 1)
    await guest.join(host.state.invite!.qrToken)
    await wait('QR join', () => host.state.prompts.length === 1)
    await guest.leave()
    await wait('cancel join', () => host.state.prompts.length === 0)
    await host.leave()
  } finally {
    host.reset()
    guest.reset()
  }
}
