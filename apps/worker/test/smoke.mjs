// Runs against a real Worker URL. Never prints pairing codes, tokens or credentials.
import assert from 'node:assert/strict'
import { once } from 'node:events'
const base = (process.env.API_URL ?? 'http://localhost:8787').replace(/\/$/, '')
const url = new URL(base)
assert(url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
async function post(path, body, credential) {
  const headers = { 'content-type': 'application/json' }
  if (credential) headers.authorization = 'Bearer ' + credential
  const res = await fetch(base + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(path + ' ' + res.status + ' ' + data.error)
  return data
}
const host = await post('/sessions', { deviceName: 'Smoke host' })
const prefix = '/sessions/' + host.sessionId
const sockets = []
async function connect(peer) {
  const socket = new WebSocket(base.replace(/^http/, 'ws') + prefix + '/ws', [
    'unishare',
    'auth.' + peer.credential,
  ])
  sockets.push(socket)
  const messages = []
  socket.addEventListener('message', (e) => {
    messages.push(JSON.parse(e.data))
  })
  await once(socket, 'open', { signal: AbortSignal.timeout(10000) })
  return {
    send: (m) => socket.send(JSON.stringify(m)),
    async expect(type) {
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        const found = messages.findIndex((m) => m.type === type || m.type === 'ERROR')
        if (found !== -1) {
          const [m] = messages.splice(found, 1)
          if (m.type === 'ERROR') throw new Error(m.error)
          return m
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error('Timed out waiting for ' + type)
    },
  }
}
async function jwk() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ])
  return crypto.subtle.exportKey('jwk', pair.publicKey)
}
try {
  const h = await connect(host)
  const guest = await post('/join', {
    deviceName: 'Smoke guest',
    code: host.code,
    pubKeyJwk: await jwk(),
  })
  const g = await connect(guest)
  const request = await h.expect('JOIN_REQUEST')
  assert.equal(request.peerId, guest.peerId)
  h.send({ type: 'HOST_DECISION', peerId: guest.peerId, approved: true, hostPubKeyJwk: await jwk() })
  assert((await g.expect('HOST_DECISION')).approved)
  await g.expect('TRANSFER_LIST_SYNC')
  h.send({
    type: 'TRANSFER_LIST_SYNC',
    items: [
      {
        id: 'fixture',
        source: 'local',
        name: 'demo.txt',
        mimeType: 'text/plain',
        size: 3,
        isFolder: false,
        addedAt: Date.now(),
      },
    ],
  })
  assert.equal((await g.expect('TRANSFER_LIST_SYNC')).items[0].id, 'fixture')
  g.send({ type: 'WEBRTC_SIGNAL', toPeerId: host.peerId, payload: { candidate: '' } })
  assert.equal((await h.expect('WEBRTC_SIGNAL')).fromPeerId, guest.peerId)
  console.log('Pairing, approval, transfer list and signaling passed.')
} finally {
  try {
    await post(prefix + '/end', {}, host.credential)
  } finally {
    for (const ws of sockets) ws.close()
  }
}
