import { useEffect, useRef, useState } from 'react'
import {
  Camera,
  Video,
  Check,
  CheckCheck,
  Paperclip,
  Send,
  X,
  Download,
  SwitchCamera,
} from 'lucide-react'
import { bytes } from '@unishare/shared/crypto'
import { session, useSession, run } from './model.ts'
import { size, saveBlob } from './files.ts'
import type { Message } from './session.ts'

async function photo(file: File) {
  const image = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height))
    canvas.width = Math.round(image.width * scale)
    canvas.height = Math.round(image.height * scale)
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
    const clean = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Could not prepare photo.'))),
        'image/jpeg',
        0.82,
      ),
    )
    return new File([clean], 'Photo.jpg', { type: 'image/jpeg' })
  } finally {
    image.close()
  }
}
async function captureFrame(video: HTMLVideoElement) {
  const w = video.videoWidth
  const h = video.videoHeight
  if (!w || !h) throw new Error('Camera is not ready yet.')
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 1600 / Math.max(w, h))
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height)
  const clean = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not capture photo.'))),
      'image/jpeg',
      0.82,
    ),
  )
  return new File([clean], 'Photo.jpg', { type: 'image/jpeg' })
}
function CameraModal({
  onCapture,
  onFallback,
  close,
}: {
  onCapture: (file: File) => void
  onFallback: () => void
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [taking, setTaking] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  useEffect(() => {
    let active = true
    let stream: MediaStream | undefined
    setReady(false)
    setError('')
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: facing } }, audio: false })
      .then((s) => {
        if (!active) {
          for (const t of s.getTracks()) t.stop()
          return
        }
        stream = s
        if (videoRef.current) {
          videoRef.current.srcObject = s
          void videoRef.current.play().catch(() => {})
        }
      })
      .catch((e: unknown) => {
        if (!active) return
        const name = e instanceof Error ? e.name : ''
        setError(
          name === 'NotAllowedError' || name === 'PermissionDeniedError'
            ? 'Camera permission denied. Allow camera access in your browser settings or choose an image file.'
            : name === 'NotFoundError' || name === 'DevicesNotFoundError'
              ? 'No camera found on this device. You can choose an image file instead.'
              : 'Could not open the camera. Try again or choose an image file.',
        )
      })
    return () => {
      active = false
      for (const t of stream?.getTracks() ?? []) t.stop()
    }
  }, [facing])
  async function snap() {
    if (!videoRef.current) return
    setTaking(true)
    try {
      const file = await captureFrame(videoRef.current)
      onCapture(file)
      close()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not capture photo.')
    } finally {
      setTaking(false)
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-label="Camera"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
    >
      <section className="dialog-content">
        <div className="row">
          <h2>Take photo</h2>
          <button className="icon" type="button" onClick={close} aria-label="Close">
            <X />
          </button>
        </div>
        {error ? (
          <p className="muted">{error}</p>
        ) : (
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={() => setReady(true)}
            className={'camera-preview' + (facing === 'user' ? ' is-front' : '')}
          />
        )}
        <div className="row">
          <button
            className="quiet"
            type="button"
            onClick={() => {
              close()
              onFallback()
            }}
          >
            Choose file
          </button>
          <div className="group">
            {!error && (
              <button
                className="icon"
                type="button"
                aria-label="Switch camera"
                title="Switch camera"
                onClick={() => setFacing((f) => (f === 'environment' ? 'user' : 'environment'))}
              >
                <SwitchCamera />
              </button>
            )}
            <button
              className="primary"
              type="button"
              disabled={!ready || taking || !!error}
              onClick={() => void snap()}
            >
              <Camera size={16} />
              {taking ? 'Capturing…' : 'Capture'}
            </button>
          </div>
        </div>
      </section>
    </dialog>
  )
}
function Attachment({ message: m }: { message: Message }) {
  const f = m.attachment!
  const image = m.inline && /^image\/(png|jpeg|gif|webp)$/.test(f.mimeType)
  const download = () => {
    if (m.inline !== undefined)
      saveBlob(new Blob([bytes(m.inline)], { type: 'application/octet-stream' }), f.name)
    else run(session.download(f, m.from, true))
  }
  return (
    <button className="chat-file" disabled={m.mine && m.inline === undefined} onClick={download}>
      {image && <img alt={f.name} src={'data:' + f.mimeType + ';base64,' + m.inline} />}
      <span>
        {f.name} · {size(f.size)} <Download size={14} />
      </span>
    </button>
  )
}
export function Chat() {
  const s = useSession()
  const [text, setText] = useState('')
  const [file, setFile] = useState<File>()
  const [sending, setSending] = useState(false)
  const [cameraOpen, setCameraOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null),
    camera = useRef<HTMLInputElement>(null),
    video = useRef<HTMLInputElement>(null),
    log = useRef<HTMLDivElement>(null)
  const lastType = useRef(0)
  const ready = s.phase === 'active' && s.peers.length > 1
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [s.messages.length, s.typing])
  async function submit() {
    setSending(true)
    try {
      await session.note(text.trim(), file)
      setText('')
      setFile(undefined)
    } finally {
      setSending(false)
    }
  }
  return (
    <section aria-label="Session chat" className="drawer">
      <div className="row">
        <strong>Session chat</strong>
        <button className="icon" aria-label="Close chat" onClick={() => session.showChat(false)}>
          <X />
        </button>
      </div>
      <div ref={log} role="log" className="messages">
        {!s.messages.length && (
          <p className="muted">
            {!ready
              ? 'Connect another device to start chatting.'
              : 'Messages are encrypted between paired devices.'}
          </p>
        )}
        {s.messages.map((m) => (
          <div key={m.from + m.msgId} className={'bubble ' + (m.mine ? 'mine' : '')}>
            {!m.mine && <strong>{m.author}</strong>}
            {m.attachment && <Attachment message={m} />}
            {m.text && <p>{m.text}</p>}
            <small>
              {new Date(m.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}{' '}
              {m.mine &&
                (m.status === 'sent' ? (
                  <Check size={14} />
                ) : (
                  <CheckCheck size={14} className={m.status === 'read' ? 'accent' : ''} />
                ))}
            </small>
          </div>
        ))}
        {s.typing && <small>{s.typing} is typing…</small>}
      </div>
      {file && (
        <div className="row">
          <span className="truncate">
            {file.name} · {size(file.size)}
          </span>
          <button className="icon" aria-label="Remove attachment" onClick={() => setFile(undefined)}>
            <X />
          </button>
        </div>
      )}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault()
          run(submit())
        }}
      >
        <input
          hidden
          ref={input}
          type="file"
          onChange={(e) => {
            setFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <input
          hidden
          ref={camera}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={(e) => {
            const img = e.target.files?.[0]
            if (img) run(photo(img).then(setFile))
            e.target.value = ''
          }}
        />
        <input
          hidden
          ref={video}
          type="file"
          accept="video/*"
          capture="environment"
          onChange={(e) => {
            setFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <button
          aria-label="Attach file"
          className="icon"
          type="button"
          disabled={!ready || sending}
          onClick={() => input.current?.click()}
        >
          <Paperclip />
        </button>
        <button
          aria-label="Take photo"
          className="icon"
          type="button"
          disabled={!ready || sending}
          onClick={() => {
            if (typeof navigator.mediaDevices?.getUserMedia === 'function') setCameraOpen(true)
            else camera.current?.click()
          }}
        >
          <Camera />
        </button>
        <button
          aria-label="Capture or choose video"
          className="icon"
          type="button"
          disabled={!ready || sending}
          onClick={() => video.current?.click()}
        >
          <Video />
        </button>
        <input
          value={text}
          disabled={!ready || sending}
          maxLength={4000}
          onChange={(e) => {
            setText(e.target.value)
            if (Date.now() - lastType.current > 1500) {
              session.typing()
              lastType.current = Date.now()
            }
          }}
          aria-label="Message"
          placeholder="Send a note to peer…"
        />
        <button
          className="primary icon"
          disabled={!ready || sending || (!text.trim() && !file)}
          aria-label="Send message"
        >
          <Send />
        </button>
      </form>
      {cameraOpen && (
        <CameraModal
          onCapture={(f) => setFile(f)}
          onFallback={() => camera.current?.click()}
          close={() => setCameraOpen(false)}
        />
      )}
    </section>
  )
}
