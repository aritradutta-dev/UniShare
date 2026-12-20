import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import {
  base64,
  ephemeral,
  sessionKey,
  seal,
  open,
  encryptChunk,
  decryptChunk,
} from '@unishare/shared/crypto'
import { control, join } from '@unishare/shared/protocol'
import { CHUNK } from '@unishare/shared/constants'
import app from '../src/index.ts'
import { code, digest, token } from '../src/services/pairing.ts'
import { bucket, Bucket, reservation, partSize } from '../src/services/b2.ts'
import * as google from '../src/services/google-drive.ts'
import { ice } from '../src/services/turn.ts'
import { CodeLockDO } from '../src/durable-objects/CodeLockDO.ts'

test('rejection sampling, leading zeros and 256-bit tokens', (t) => {
  const random = token()
  assert.match(random, /^[\w-]{43}$/)
  const values = [4294000000, 4294967295, 1000001]
  t.mock.method(crypto, 'getRandomValues', (b) => {
    b[0] = values.shift()
    return b
  })
  assert.equal(code(), '000001')
  assert.equal(values.length, 0)
})
test('atomic code reservation, rejection counter and five minute expiry', async (t) => {
  const kv = new Map()
  kv.put = kv.set.bind(kv)
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const obj = new CodeLockDO({ storage: { kv, setAlarm: async () => {} } })
  const call = (op, b = {}) =>
    obj.fetch(new Request('https://lock/' + op, { method: 'POST', body: JSON.stringify(b) }))
  const claim = { expiresAt: 300000, binding: 'session' }
  const res = await Promise.all([call('claim', claim), call('claim', claim)])
  assert.deepEqual(
    res.map((r) => r.status),
    [204, 409],
  )
  for (let i = 1; i <= 5; i++) assert.equal((await (await call('fail', claim)).json()).locked, i === 5)
  assert.equal((await call('lookup')).status, 404)
  now = 300001
  await obj.alarm()
  assert.equal(kv.size, 0)
  assert.equal((await call('claim', { expiresAt: 600000 })).status, 204)
  now = 600000
  assert.equal((await call('lookup')).status, 404)
})
test('protocol rejects plaintext, private keys, ambiguous invites and path-like item IDs', () => {
  assert.equal(
    control.safeParse({
      type: 'CHAT_FALLBACK',
      toPeerId: 'p',
      msgId: 'm',
      ivB64: btoa('i'.repeat(12)),
      ciphertextB64: btoa('x'.repeat(18)),
      text: 'hello',
    }).success,
    false,
  )
  const pubKeyJwk = { kty: 'EC', crv: 'P-256', x: token(), y: token() }
  const input = { deviceName: 'test', code: '123456', pubKeyJwk }
  assert(join.safeParse(input).success)
  assert(!join.safeParse({ ...input, pubKeyJwk: { ...pubKeyJwk, d: 'secret' } }).success)
  assert(!join.safeParse({ ...input, token: token() }).success)
  assert(
    !control.safeParse({ type: 'DOWNLOAD', itemId: '../abc', status: 'started', mode: 'direct' })
      .success,
  )
})
test('paired peers agree on a chat key and authenticate metadata', async () => {
  const a = await ephemeral(),
    b = await ephemeral()
  const salt = await digest(token())
  const remote = await crypto.subtle.exportKey('jwk', b.publicKey)
  const ka = await sessionKey(a.privateKey, remote, salt, 'session', 'guest')
  const kb = await sessionKey(
    b.privateKey,
    await crypto.subtle.exportKey('jwk', a.publicKey),
    salt,
    'session',
    'guest',
  )
  const box = await seal(ka, new Uint8Array([1, 2, 3]), 'message-1')
  assert.deepEqual(new Uint8Array(await open(kb, box, 'message-1')), new Uint8Array([1, 2, 3]))
  await assert.rejects(open(kb, box, 'message-2'))
  const other = await sessionKey(a.privateKey, remote, salt, 'session', 'guest2')
  await assert.rejects(open(other, box, 'message-1'))
})
test('B2 framing authenticates file, chunk index and final flag', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ])
  const plain = new Uint8Array([1, 2, 3])
  const frame = await encryptChunk(key, plain, 'x', 0, true)
  assert.equal(frame.length, 31)
  assert.deepEqual(new Uint8Array(await decryptChunk(key, frame, 'x', 0, true)), plain)
  await assert.rejects(decryptChunk(key, frame, 'x', 1, true))
  await assert.rejects(decryptChunk(key, frame, 'x', 0, false))
  await assert.rejects(decryptChunk(key, frame, 'y', 0, true))
})
test('relay presigner receives a fixed key, exact encrypted length, short expiry and part bounds', async () => {
  const file = reservation('room', 'file', CHUNK + 2)
  file.uploadId = 'test/+'
  assert.equal(partSize(file, 1), CHUNK + 28)
  assert.equal(partSize(file, 2), 30)
  const b = await bucket({
    B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
    B2_BUCKET: 'bucket',
    B2_KEY_ID: 'demo',
    B2_APP_KEY: 'test-only',
  })
  const url = new URL((await b.sign(file, 2)).url)
  assert.equal(url.pathname, '/bucket/sessions/room/file')
  assert.equal(url.searchParams.get('uploadId'), 'test/+')
  assert.equal(url.searchParams.get('X-Amz-Expires'), '120')
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host')
  assert.match(url.searchParams.get('X-Amz-Signature'), /^[a-f0-9]{64}$/)
  assert.equal(new URL((await b.sign(file)).url).searchParams.get('X-Amz-SignedHeaders'), 'host')
  await assert.rejects(b.sign(file, 3))
  await assert.rejects(b.complete(file, ['only1']))
})
test('B2 cleanup aborts unfinished uploads and targets explicit versions and delete markers', async (t) => {
  // Node Web Crypto lacks Workers' Content-MD5 extension.
  t.mock.method(crypto.subtle, 'digest', async (alg) => {
    assert.equal(alg, 'MD5')
    return new ArrayBuffer(16)
  })
  const calls = []
  const responses = [
    '<ListMultipartUploadsResult><Upload><Key>sessions/r/x</Key><UploadId>abc</UploadId></Upload></ListMultipartUploadsResult>',
    '',
    '<ListVersionsResult><Version><Key>sessions/r/x</Key><VersionId>001</VersionId></Version><DeleteMarker><Key>sessions/r/x</Key><VersionId>002</VersionId></DeleteMarker><Version><Key>sessions/other/y</Key><VersionId>003</VersionId></Version></ListVersionsResult>',
    '<DeleteResult/>',
  ]
  const b = new Bucket('https://bucket.test/', {
    async fetch(url, opts) {
      calls.push({ url, ...opts })
      return new Response(responses.shift())
    },
  })
  assert(await b.purge('sessions/r/'))
  assert.equal(calls[1].method, 'DELETE')
  assert.match(calls[1].url, /uploadId=abc/)
  assert.match(calls[3].body, /<VersionId>001</)
  assert.match(calls[3].body, /<VersionId>002</)
  assert.doesNotMatch(calls[3].body, /other/)
})
test('Drive OAuth uses PKCE, encrypted refresh tokens, streaming exports, range and disconnect', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'))
  const DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return { run: () => db.prepare(sql).run(...args), first: () => db.prepare(sql).get(...args) }
        },
      }
    },
    batch(statements) {
      statements.forEach((s) => s.run())
    },
  }
  const env = {
    DB,
    APP_ORIGIN: 'https://app.test',
    TOKEN_ENCRYPTION_KEY: base64(crypto.getRandomValues(new Uint8Array(32))),
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
  }
  const auth = await google.start(env)
  assert.equal(new URL(auth.url).searchParams.get('code_challenge_method'), 'S256')
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.includes('oauth2.googleapis.com')) {
      if (opts.body.has('refresh_token')) assert.equal(opts.body.get('refresh_token'), 'stored-secret')
      else assert.equal(opts.body.get('code_verifier'), auth.verifier)
      return Response.json({
        access_token: 'test',
        refresh_token: 'stored-secret',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/drive.file',
      })
    }
    if (url.includes('userinfo'))
      return Response.json({ sub: 'user', email: 'test@example.com', email_verified: true })
    assert.equal(opts.headers.get('authorization'), 'Bearer test')
    if (url.includes('/export?')) assert.match(url, /application%2Fpdf/)
    else assert.equal(opts.headers.get('range'), 'bytes=1-')
    return new Response('file')
  })
  const account = await google.connect(env, 'code', auth.verifier)
  assert.notEqual(
    db.prepare('SELECT * FROM oauth_tokens').get().encrypted_refresh_token,
    'stored-secret',
  )
  const item = {
    source: 'gdrive',
    id: 'allowed',
    name: 'test',
    mimeType: 'application/vnd.google-apps.document',
  }
  const response = await google.download(env, account, item, null)
  assert.match(response.headers.get('Content-Disposition'), /test.pdf/)
  assert.equal(await response.text(), 'file')
  await google.download(env, account, { ...item, mimeType: 'text/plain' }, 'bytes=1-')
  await google.disconnect(env, account)
  await assert.rejects(google.access(env, account), /drive_disconnected/)
  db.close()
})
test('TURN is optional, credentials are temporary', async (t) => {
  assert.equal((await ice({})).turn, false)
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.match(url, /generate-ice-servers$/)
    assert.equal(JSON.parse(opts.body).ttl, 600)
    return Response.json({ iceServers: [{ urls: ['turn:test'] }] })
  })
  assert.equal((await ice({ CF_TURN_TOKEN_ID: 'id', CF_TURN_API_TOKEN: 'secret' })).turn, true)
})
test('rejects insecure transport, foreign origins, oversized requests and public internal routes', async () => {
  const env = { APP_ORIGIN: 'https://app.test' }
  const call = (path, init = {}) => app.request('https://api.test' + path, init, env)
  assert.equal((await app.request('http://api.test/health', {}, env)).status, 400)
  assert.equal((await call('/health', { headers: { origin: 'https://other.test' } })).status, 403)
  assert.equal((await call('/sessions', { method: 'POST', body: 'a'.repeat(66000) })).status, 413)
  assert.equal(
    (await call('/sessions/' + crypto.randomUUID() + '/takedown', { method: 'POST' })).status,
    404,
  )
  assert.equal(
    (await call('/admin/sessions/' + crypto.randomUUID() + '/takedown', { method: 'POST' })).status,
    403,
  )
})
