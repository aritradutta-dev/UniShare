import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { RTC_CHUNK, exportsByMime } from '@unishare/shared/constants'
import { fileRequest, type TransferItem } from '@unishare/shared/protocol'

export type Progress = (bytes: number) => void
export function size(bytes: number) {
  const i = Math.min(4, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)))
  return Number((bytes / 1024 ** i).toFixed(i ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i]
}
export function safeName(name: string) {
  return (
    name
      .replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 245) || 'download'
  )
}
export function saveBlob(file: Blob, name: string) {
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = safeName(name)
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
type WithPicker = Window & {
  showDirectoryPicker?: (o: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>
  showSaveFilePicker?: (o: { suggestedName: string }) => Promise<FileSystemFileHandle>
}
export type Destination = Awaited<ReturnType<typeof destination>>
export type DownloadBatch = { folder?: FileSystemDirectoryHandle; index: number }
export async function chooseFolder(): Promise<DownloadBatch> {
  const root = await (window as WithPicker).showDirectoryPicker?.({ mode: 'readwrite' })
  const folder = await root?.getDirectoryHandle('UniShare-' + crypto.randomUUID().slice(0, 12), {
    create: true,
  })
  return { folder, index: 0 }
}
export async function destination(item: TransferItem, batch?: DownloadBatch) {
  const ext = Object.hasOwn(exportsByMime, item.mimeType)
    ? exportsByMime[item.mimeType as keyof typeof exportsByMime][1]
    : ''
  const name = safeName(item.name) + ext
  const picker = (window as WithPicker).showSaveFilePicker
  let file: FileSystemFileHandle | undefined
  let directory: FileSystemDirectoryHandle | undefined
  if (batch?.folder) {
    // Number untrusted names inside a fresh folder to avoid replacing existing files.
    file = await batch.folder.getFileHandle(++batch.index + '-' + name, { create: true })
  } else if (!batch && picker) file = await picker.call(window, { suggestedName: name })
  else if (item.size > 64 * 1024 ** 2) {
    if (!navigator.storage?.getDirectory)
      throw new Error('For large files, use a browser with disk streaming support.')
    directory = await navigator.storage.getDirectory()
    file = await directory.getFileHandle('unishare-' + crypto.randomUUID(), { create: true })
  }
  const stream = await file?.createWritable()
  const parts: BlobPart[] = []
  let length = 0
  return {
    get length() {
      return length
    },
    async write(data: Uint8Array<ArrayBuffer>) {
      if (stream) await stream.write(data)
      else {
        if (length + data.length > 128 * 1024 ** 2)
          throw new Error('This download needs a browser with disk streaming support.')
        parts.push(data)
      }
      length += data.byteLength
    },
    async restart() {
      if (stream) {
        await stream.truncate(0)
        await stream.seek(0)
      }
      parts.length = 0
      length = 0
    },
    async finish() {
      if (stream) await stream.close()
      if (directory && file) {
        saveBlob(await file.getFile(), name)
        const temp = file.name
        setTimeout(() => void directory.removeEntry(temp).catch(() => {}), 60_000)
      } else if (!file) saveBlob(new Blob(parts, { type: 'application/octet-stream' }), name)
    },
    async abort() {
      await stream?.abort().catch(() => {})
      if (file) await (directory ?? batch?.folder)?.removeEntry(file.name).catch(() => {})
    },
  }
}
export async function pipeDownload(
  res: Response,
  sink: Destination,
  progress: Progress,
  signal: AbortSignal,
) {
  if (!res.ok || !res.body) throw new Error('The file could not be downloaded.')
  const reader = res.body.getReader()
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      await sink.write(value)
      progress(sink.length)
    }
  } finally {
    reader.releaseLock()
  }
}

function waitForDrain(dc: RTCDataChannel, signal: AbortSignal) {
  if (dc.bufferedAmount <= 1048576) return
  return new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      dc.removeEventListener('bufferedamountlow', ok)
      dc.removeEventListener('close', fail)
      signal.removeEventListener('abort', fail)
    }
    function ok() {
      stop()
      resolve()
    }
    function fail() {
      stop()
      reject(new Error('Connection interrupted.'))
    }
    const timer = setTimeout(fail, 30_000)
    dc.addEventListener('bufferedamountlow', ok)
    dc.addEventListener('close', fail)
    signal.addEventListener('abort', fail)
  })
}
// Only open a source after a validated request. The receiver grants another window
// once it has actually written the previous one, bounding the disk writer's backlog.
export function serveFile(
  dc: RTCDataChannel,
  lookup: (id: string) => File | undefined,
  start: (id: string) => { signal: AbortSignal; progress: Progress; finish: (ok: boolean) => void },
) {
  let started = false,
    credit = 0
  let wake: (() => void) | undefined
  dc.bufferedAmountLowThreshold = 262144
  dc.onmessage = async (event) => {
    if (started) {
      if (event.data === 'ack') {
        credit = Math.min(2, credit + 1)
        wake?.()
      }
      return
    }
    started = true
    let job: ReturnType<typeof start> | undefined
    try {
      const { itemId, resumeOffset } = fileRequest.parse(JSON.parse(event.data))
      const file = lookup(itemId)
      if (!file || resumeOffset > file.size || dc.label !== 'file-' + itemId)
        throw new Error('Not shared')
      job = start(itemId)
      const { signal, progress } = job
      signal.addEventListener(
        'abort',
        () => {
          dc.close()
          wake?.()
        },
        { once: true },
      )
      dc.onclose = () => wake?.()
      const hash = sha256.create()
      credit = 2
      let frames = 0
      // Hash the entire file, including the already-confirmed prefix on resume.
      for (let offset = 0; offset < file.size;) {
        signal.throwIfAborted()
        if (dc.readyState !== 'open' || lookup(itemId) !== file) throw new Error('Cancelled')
        if (offset >= resumeOffset && frames % 64 === 0) {
          if (!credit)
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('Receiver stalled')), 30000)
              wake = () => {
                clearTimeout(timer)
                wake = undefined
                resolve()
              }
            })
          credit--
        }
        await waitForDrain(dc, signal)
        const end = Math.min(offset + RTC_CHUNK, offset < resumeOffset ? resumeOffset : file.size)
        const data = await file.slice(offset, end).arrayBuffer()
        hash.update(new Uint8Array(data))
        if (offset >= resumeOffset) {
          signal.throwIfAborted()
          dc.send(data)
          frames++
          progress(end)
        }
        offset = end
      }
      dc.send(JSON.stringify({ digest: bytesToHex(hash.digest()) }))
      job.finish(true)
    } catch {
      job?.finish(false)
      if (dc.readyState === 'open') dc.send('unavailable')
      dc.close()
    }
  }
}
export function receiver(sink: Destination, item: TransferItem, progress: Progress) {
  const hash = sha256.create()
  return (dc: RTCDataChannel, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      let finished = false,
        frames = 0
      let pending = Promise.resolve()
      dc.binaryType = 'arraybuffer'
      const reset = () => setTimeout(() => stop(new Error('Transfer timed out.')), 45000)
      let timeout = reset()
      const stop = (error?: Error) => {
        if (finished) return
        finished = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        dc.close()
        if (error) reject(error)
        else resolve()
      }
      const abort = () => stop(new Error('Transfer cancelled.'))
      signal.addEventListener('abort', abort, { once: true })
      dc.onopen = () =>
        dc.send(JSON.stringify({ type: 'FILE_REQ', itemId: item.id, resumeOffset: sink.length }))
      dc.onclose = () => {
        void pending.then(() => stop(new Error('Connection interrupted.')))
      }
      dc.onerror = () => {
        void pending.then(() => stop(new Error('Connection interrupted.')))
      }
      dc.onmessage = ({ data }) => {
        pending = pending
          .then(async () => {
            if (finished) return
            clearTimeout(timeout)
            timeout = reset()
            if (typeof data === 'string') {
              if (data === 'unavailable') throw new Error('The file is no longer available.')
              const { digest } = JSON.parse(data)
              if (sink.length !== item.size || digest !== bytesToHex(hash.digest()))
                throw new Error('File integrity check failed.')
              stop()
              return
            }
            if (
              !(data instanceof ArrayBuffer) ||
              data.byteLength > RTC_CHUNK ||
              sink.length + data.byteLength > item.size
            )
              throw new Error('Invalid file data.')
            const chunk = new Uint8Array(data)
            await sink.write(chunk)
            hash.update(chunk)
            progress(sink.length)
            if (++frames % 64 === 0 && dc.readyState === 'open') dc.send('ack')
          })
          .catch(stop)
      }
    })
}
