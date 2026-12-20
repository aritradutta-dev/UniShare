import { exerciseClient } from '../../web/test/integration.ts'
import app from '../src/index.ts'
export { SessionDO, CodeLockDO } from '../src/index.ts'
import { ephemeral, sessionKey, seal, open } from '@unishare/shared/crypto'
import { bucket, reservation, Bucket } from '../src/services/b2.ts'

const assert = (v: unknown, msg: string) => {
  if (!v) throw new Error(msg)
}
export default {
  async test(_: unknown, env: any) {
    await exerciseClient(env)
    const api = async (
      path: string,
      body?: unknown,
      credential?: string,
      status = 200,
      extraHeaders = {},
    ) => {
      const headers: any = {
        'Content-Type': 'application/json',
        origin: env.APP_ORIGIN,
        ...extraHeaders,
      }
      if (credential) headers.authorization = 'Bearer ' + credential
      const res = await app.fetch(
        new Request('https://api.test' + path, {
          method: body ? 'POST' : 'GET',
          headers,
          body: JSON.stringify(body),
        }),
        env,
      )
      const data: any = await res.json()
      assert(
        res.status === status,
        path + ' expected ' + status + ' got ' + res.status + ' ' + data.error,
      )
      assert(res.headers.get('access-control-allow-origin') === env.APP_ORIGIN, 'missing cors')
      return data
    }
    const b2 = await bucket({
      ...env,
      B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
      B2_BUCKET: 'demo',
      B2_KEY_ID: 'demo',
      B2_APP_KEY: 'test-only',
    })
    const signed = await b2.sign({ ...reservation('room', 'file', 23), uploadId: 'demo' }, 1)
    assert(
      new URL(signed.url).searchParams.get('X-Amz-SignedHeaders') === 'content-length;host',
      'Worker upload signing',
    )
    const cleanup = new Bucket('https://storage.test/', {
      async sign() {
        throw new Error('unexpected signing')
      },
      async fetch(url, options) {
        if (options.method === 'GET')
          return new Response(
            '<ListVersionsResult><Version><Key>sessions/test/x</Key><VersionId>abc</VersionId></Version></ListVersionsResult>',
          )
        assert(new Headers(options.headers).has('Content-MD5'), 'missing checksum')
        return new Response('<DeleteResult/>')
      },
    })
    assert(await cleanup.purge('sessions/test/x', true), 'version cleanup')
    const hostKey = await ephemeral()
    const hostPubKeyJwk = await crypto.subtle.exportKey('jwk', hostKey.publicKey)
    const key = await ephemeral()
    const pubKeyJwk = await crypto.subtle.exportKey('jwk', key.publicKey)
    const host = await api('/sessions', { deviceName: 'Desktop' }, undefined, 201)
    let path = '/sessions/' + host.sessionId + '/'
    const connect = async (credential: string) => {
      const res = await app.fetch(
        new Request('https://api.test' + path + 'ws', {
          headers: {
            upgrade: 'websocket',
            origin: env.APP_ORIGIN,
            'Sec-WebSocket-Protocol': 'unishare, auth.' + credential,
          },
        }),
        env,
      )
      if (!res.webSocket) throw new Error('socket ' + res.status + ' ' + (await res.text()))
      const ws = res.webSocket
      const events: any[] = []
      ws.accept()
      ws.addEventListener('message', (e) => {
        events.push(JSON.parse(e.data as string))
      })
      return {
        ws,
        send: (data: any) => ws.send(JSON.stringify(data)),
        async wait(type: string) {
          for (let i = 0; i < 250; i++) {
            const index = events.findIndex((m) => m.type === type)
            if (index !== -1) return events.splice(index, 1)[0]
            await new Promise((resolve) => setTimeout(resolve, 10))
          }
          throw new Error('timeout ' + type + ' received ' + events.map((m) => m.type + ':' + m.error))
        },
      }
    }
    const h = await connect(host.credential)
    const guest = await api('/join', { deviceName: 'Phone', code: host.code, pubKeyJwk }, undefined, 202)
    await api(path + 'state', undefined, guest.credential, 403)
    const g = await connect(guest.credential)
    await g.wait('PENDING')
    const request = await h.wait('JOIN_REQUEST')
    assert(request.peerId === guest.peerId, 'wrong peer')
    const sender = await sessionKey(
      hostKey.privateKey,
      request.pubKeyJwk,
      request.binding,
      host.sessionId,
      request.peerId,
    )
    h.send({ type: 'HOST_DECISION', peerId: guest.peerId, approved: true, hostPubKeyJwk })
    const approval = await g.wait('HOST_DECISION')
    const receiver = await sessionKey(
      key.privateKey,
      approval.hostPubKeyJwk,
      guest.binding,
      guest.sessionId,
      guest.peerId,
    )
    await g.wait('TRANSFER_LIST_SYNC')
    g.send({ type: 'TRANSFER_LIST_SYNC', items: [] })
    assert((await g.wait('ERROR')).error === 'host_only', 'guest wrote manifest')
    const item = {
      id: 'demo',
      name: 'demo.txt',
      size: 100,
      source: 'local',
      mimeType: 'text/plain',
      isFolder: false,
      addedAt: Date.now(),
    }
    h.send({ type: 'TRANSFER_LIST_SYNC', items: [item] })
    assert((await g.wait('TRANSFER_LIST_SYNC')).items[0].id === item.id, 'sync failed')
    g.send({
      type: 'WEBRTC_SIGNAL',
      fromPeerId: 'spoof',
      toPeerId: host.peerId,
      payload: { candidate: 'test' },
    })
    assert((await h.wait('WEBRTC_SIGNAL')).fromPeerId === guest.peerId, 'spoof')
    await api(path + 'relay/demo/start', {}, guest.credential, 403)
    await api(path + 'relay/demo/start', {}, host.credential, 403)
    const authorized = { 'X-Relay-Token': env.RELAY_HOST_TOKEN }
    h.send({ type: 'TRANSFER_LIST_SYNC', items: [{ ...item, size: 5368709120 }] })
    await g.wait('TRANSFER_LIST_SYNC')
    const quota = await api(path + 'relay/demo/start', {}, host.credential, 413, authorized)
    assert(quota.error === 'quota_exceeded', 'quota must include encryption overhead')
    h.send({ type: 'TRANSFER_LIST_SYNC', items: [] })
    await g.wait('TRANSFER_LIST_SYNC')
    await api(path + 'relay/demo/download', {}, guest.credential, 404)
    await api(path + 'ice', undefined, guest.credential)
    await api(path + 'drive/download/unlisted', undefined, guest.credential, 404)
    await api(path + 'drive/picker', undefined, guest.credential, 403)
    g.ws.close(1000)
    for (let i = 0; i < 50; i++) {
      const state = await h.wait('SESSION_STATE')
      if (state.peers.some((p: any) => p.peerId === guest.peerId && !p.online)) break
    }
    h.send({
      type: 'CHAT_FALLBACK',
      toPeerId: guest.peerId,
      msgId: 'm1',
      ...(await seal(sender, new Uint8Array([42]), 'm1')),
    })
    h.send({ type: 'EXTEND_SESSION' })
    await h.wait('SESSION_EXTENDED')
    const back = await connect(guest.credential)
    const delivered = await back.wait('CHAT_FALLBACK')
    assert(delivered.msgId === 'm1', 'replay')
    assert(new Uint8Array(await open(receiver, delivered, delivered.msgId))[0] === 42, 'decryption')
    h.send({ type: 'KICK', peerId: guest.peerId })
    await back.wait('SESSION_ENDED')
    await api(path + 'state', undefined, guest.credential, 401)
    const rotated = await api(path + 'code', {}, host.credential)
    await api('/join', { deviceName: 'Old', token: host.qrToken, pubKeyJwk }, undefined, 404)
    for (let i = 0; i < 5; i++) {
      const peer = await api(
        '/join',
        { deviceName: 'deny', token: rotated.qrToken, pubKeyJwk },
        undefined,
        202,
      )
      await h.wait('JOIN_REQUEST')
      h.send({ type: 'HOST_DECISION', peerId: peer.peerId, approved: false })
    }
    await h.wait('CODE_LOCKED')
    await api('/join', { deviceName: 'locked', code: rotated.code, pubKeyJwk }, undefined, 404)
    await api(path + 'end', {}, host.credential)
    await h.wait('SESSION_ENDED')
    await api(path + 'state', undefined, host.credential, 410)
    const multi = await api('/sessions', { deviceName: 'Multi' }, undefined, 201)
    const participants = []
    for (let i = 0; i < 5; i++)
      participants.push(
        await api('/join', { deviceName: 'Phone' + i, token: multi.qrToken, pubKeyJwk }, undefined, 202),
      )
    assert(new Set(participants.map((peer) => peer.peerId)).size === 5, 'peer ID collision')
    await api('/join', { deviceName: 'Sixth', code: multi.code, pubKeyJwk }, undefined, 409)
    await api('/admin/sessions/' + multi.sessionId + '/takedown', {}, env.ADMIN_TOKEN)
    await api('/sessions/' + multi.sessionId + '/state', undefined, multi.credential, 410)
    const idle = await api('/sessions', { deviceName: 'Idle' }, undefined, 201)
    path = '/sessions/' + idle.sessionId + '/'
    const timer = await connect(idle.credential)
    await timer.wait('SESSION_WARNING')
    timer.send({ type: 'EXTEND_SESSION' })
    await timer.wait('SESSION_EXTENDED')
    await timer.wait('SESSION_WARNING')
    assert((await timer.wait('SESSION_ENDED')).reason === 'timeout', 'idle expiration')
    await api(path + 'state', undefined, idle.credential, 410)
    for (let i = 0; i < 2; i++)
      await api('/join', { deviceName: 'old', code: host.code, pubKeyJwk }, undefined, 404)
    await api('/join', { deviceName: 'limited', code: host.code, pubKeyJwk }, undefined, 429)
  },
}
