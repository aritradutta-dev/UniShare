import { SignatureV4 } from '@smithy/signature-v4'
import { Sha256WebCrypto } from '@smithy/core/checksum'
import { HttpRequest } from '@smithy/core/transport'
import { XMLParser } from 'fast-xml-parser'
import { CHUNK, FRAME_OVERHEAD } from '@unishare/shared/constants'
import { base64 } from '@unishare/shared/crypto'
import { check, type Env } from '../common.ts'

export type Relay = {
  readers?: string[]
  key: string
  uploadId?: string
  bytes: number
  parts: number
  status: 'starting' | 'uploading' | 'completing' | 'ready'
}
export function reservation(sessionId: string, fileId: string, size: number): Relay {
  const parts = Math.max(1, Math.ceil(size / CHUNK))
  return {
    key: 'sessions/' + sessionId + '/' + fileId,
    parts,
    bytes: size + parts * FRAME_OVERHEAD,
    status: 'starting',
  }
}
export function partSize(file: Relay, number: number) {
  check(number >= 1 && number <= file.parts, 400, 'bad_part')
  return number === file.parts
    ? file.bytes - (number - 1) * (CHUNK + FRAME_OVERHEAD)
    : CHUNK + FRAME_OVERHEAD
}
const xml = new XMLParser({
  parseTagValue: false,
  processEntities: false,
  isArray: (tag) => ['Version', 'DeleteMarker', 'Upload', 'Error'].includes(tag),
})
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
type Version = { Key: string; VersionId: string }
type Upload = { Key: string; UploadId: string }

export async function bucket(env: Env) {
  check(env.B2_APP_KEY && env.B2_KEY_ID && env.B2_BUCKET && env.B2_ENDPOINT, 503, 'relay_not_configured')
  const region = new URL(env.B2_ENDPOINT).hostname.split('.')[1]
  const signer = new SignatureV4({
    credentials: { accessKeyId: env.B2_KEY_ID, secretAccessKey: env.B2_APP_KEY },
    region,
    service: 's3',
    sha256: Sha256WebCrypto,
    uriEscapePath: false,
  })
  function request(url: URL, method: string, headers: Record<string, string>, body?: string) {
    return new HttpRequest({
      protocol: url.protocol,
      hostname: url.hostname,
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: { host: url.host, ...headers },
      body,
    })
  }
  const client: Signer = {
    async sign(path, method, headers) {
      const url = new URL(path)
      const signed = await signer.presign(
        request(url, method, { ...headers, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }),
        { expiresIn: 120 },
      )
      for (const [name, value] of Object.entries(signed.query ?? {})) {
        check(typeof value === 'string', 502, 'invalid_signed_url')
        url.searchParams.set(name, value)
      }
      return url.href
    },
    async fetch(path, { method, body, headers }) {
      const signed = await signer.sign(request(new URL(path), method, headers, body))
      return fetch(path, { method, body, headers: signed.headers, redirect: 'error' })
    },
  }
  return new Bucket(env.B2_ENDPOINT + '/' + env.B2_BUCKET + '/', client)
}
type Signer = {
  sign(url: string, method: string, headers: Record<string, string>): Promise<string>
  fetch(
    url: string,
    options: { method: string; body?: string; headers: Record<string, string> },
  ): Promise<Response>
}
export class Bucket {
  base: string
  client: Signer
  constructor(base: string, client: Signer) {
    this.base = base
    this.client = client
  }
  async request(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
    const res = await this.client.fetch(this.base + path, { method, body, headers })
    if (method === 'DELETE' && res.status === 404) return {}
    check(res.ok, 502, 'relay_provider_error')
    const parsed = xml.parse(await res.text())
    check(!parsed.Error && !parsed.DeleteResult?.Error, 502, 'relay_provider_error')
    return parsed
  }
  async initiate(key: string): Promise<string> {
    const data = await this.request('POST', key + '?uploads=')
    const uploadId = data.InitiateMultipartUploadResult?.UploadId
    check(typeof uploadId === 'string', 502, 'relay_provider_error')
    return uploadId
  }
  async sign(file: Relay, part?: number) {
    const params = new URLSearchParams()
    const headers: Record<string, string> = {}
    if (part !== undefined) {
      headers['content-length'] = String(partSize(file, part))
      params.set('partNumber', String(part))
      params.set('uploadId', file.uploadId!)
    }
    const url = await this.client.sign(
      this.base + file.key + '?' + params,
      part ? 'PUT' : 'GET',
      headers,
    )
    return { url, expiresIn: 120 }
  }
  async complete(file: Relay, etags: string[]) {
    check(etags.length === file.parts, 400, 'part_count_mismatch')
    const parts = etags
      .map(
        (e, i) => '<Part><PartNumber>' + (i + 1) + '</PartNumber><ETag>' + escape(e) + '</ETag></Part>',
      )
      .join('')
    const result = await this.request(
      'POST',
      file.key + '?uploadId=' + encodeURIComponent(file.uploadId!),
      '<CompleteMultipartUpload>' + parts + '</CompleteMultipartUpload>',
      { 'Content-Type': 'application/xml' },
    )
    check(result.CompleteMultipartUploadResult, 502, 'completion_failed')
  }
  async abort(key: string, uploadId: string) {
    await this.request('DELETE', key + '?uploadId=' + encodeURIComponent(uploadId))
  }
  // Re-list the first page after deleting it. A bounded batch keeps alarms within subrequest limits.
  async purge(prefix: string, exact = false) {
    const query = '&prefix=' + encodeURIComponent(prefix)
    const scoped = (key: string) => (exact ? key === prefix : key.startsWith(prefix))
    if (!exact) {
      const pending = (await this.request('GET', '?uploads=&max-uploads=12' + query))
        .ListMultipartUploadsResult
      check(pending, 502, 'relay_list_failed')
      for (const entry of (pending.Upload ?? []) as Upload[]) {
        check(scoped(entry.Key), 502, 'relay_scope')
        await this.abort(entry.Key, entry.UploadId)
      }
      if (pending.IsTruncated === 'true') return false
    }
    const listing = (await this.request('GET', '?versions=&max-keys=1000' + query)).ListVersionsResult
    check(listing, 502, 'relay_list_failed')
    const versions: Version[] = [...(listing.Version ?? []), ...(listing.DeleteMarker ?? [])].filter(
      (v) => scoped(v.Key),
    )
    if (versions.length) {
      const entries = versions
        .map(
          (v) =>
            '<Object><Key>' +
            escape(v.Key) +
            '</Key><VersionId>' +
            escape(v.VersionId) +
            '</VersionId></Object>',
        )
        .join('')
      const body = '<Delete>' + entries + '</Delete>'
      const md5 = await crypto.subtle.digest('MD5', new TextEncoder().encode(body))
      const result = await this.request('POST', '?delete=', body, {
        'Content-MD5': base64(new Uint8Array(md5)),
        'Content-Type': 'application/xml',
      })
      check(result.DeleteResult !== undefined, 502, 'relay_delete_failed')
    }
    return listing.IsTruncated !== 'true'
  }
}
