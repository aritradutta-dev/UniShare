import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  CloudUpload,
  Cloud,
  FolderOpen,
  Moon,
  Sun,
  Triangle,
  RefreshCw,
  Copy,
  Check,
  Download,
  X,
  Users,
  ShieldCheck,
  QrCode,
  ArrowRight,
  FolderPlus,
  Clock3,
  LogOut,
  Link2,
  ChevronRight,
} from 'lucide-react'
import QR from 'qrcode'
import { zipSync } from 'fflate'
import type { TransferItem } from '@unishare/shared/protocol'
import { Chat } from './Chat.tsx'
import { Drive } from './Drive.tsx'
import { StarsButton } from './StarsButton.tsx'
import { session, useSession, clock, run } from './model.ts'
import { size, chooseFolder } from './files.ts'

const repo = 'aritradutta-dev/UniShare'
function useNow() {
  const [now, set] = useState(Date.now)
  useEffect(() => {
    const t = setInterval(() => set(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  return now
}
function Top({ manage }: { manage: () => void }) {
  const s = useSession(),
    now = useNow()
  const [light, setLight] = useState(() => localStorage.getItem('theme') === 'light')
  const [stars, setStars] = useState<number>()
  useEffect(() => {
    document.documentElement.dataset.theme = light ? 'light' : 'dark'
    localStorage.setItem('theme', light ? 'light' : 'dark')
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', light ? '#f9f9ff' : '#0a0e17')
  }, [light])
  useEffect(() => {
    fetch('https://api.github.com/repos/' + repo, { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : null))
      .then((r) => {
        if (typeof r?.stargazers_count === 'number') setStars(r.stargazers_count)
      })
      .catch(() => {})
  }, [])
  return (
    <header className="top row">
      <div className="group timer">
        <span className={'dot ' + (s.warning ? 'sleep' : s.phase)} />
        <span>
          {s.phase === 'retrying'
            ? 'Reconnecting'
            : s.warning
              ? 'Sleep mode'
              : 'Session timer'}
        </span>
        <time title={s.expiresAt ? 'Time until session ends' : 'Timer starts when a session opens'}>
          {s.expiresAt ? clock(s.expiresAt - now) : '01:00'}
        </time>
        {s.phase === 'active' && (
          <button className="pill" aria-label="Manage session" onClick={manage}>
            <Users size={16} />
            {s.peers.length}
          </button>
        )}
      </div>
      <div className="group">
        <button
          className="icon theme"
          aria-label={light ? 'Switch to dark mode' : 'Switch to light mode'}
          onClick={() => setLight(!light)}
        >
          {light ? <Moon /> : <Sun />}
        </button>
        <StarsButton
          base={stars ?? 0}
          href={'https://github.com/' + repo}
          label="UniShare"
          tooltipPlacement="bottom"
        />
      </div>
    </header>
  )
}
function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  const { error } = useSession()
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      aria-label={title}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <section className="dialog-content">
        <div className="row">
          <h2>{title}</h2>
          <button className="icon" onClick={close} aria-label="Close">
            <X />
          </button>
        </div>
        {children}
        {error && <ErrorText />}
      </section>
    </dialog>
  )
}
function SleepModal({ expiresAt }: { expiresAt: number }) {
  const now = useNow()
  return (
    <Modal title="Sleep mode" close={() => session.extend()}>
      <p>
        No activity for 20 seconds. This session is in sleep mode and will end in{' '}
        <time>{clock(expiresAt - now)}</time>.
      </p>
      <button className="primary" onClick={() => session.extend()}>
        Wake up session
      </button>
    </Modal>
  )
}
function ErrorText() {
  const { error } = useSession()
  return (
    <div role="alert" className="alert row">
      <span>{error}</span>
      <button className="icon" aria-label="Dismiss" onClick={() => session.set({ error: '' })}>
        <X />
      </button>
    </div>
  )
}
function CodeInput() {
  const [digits, set] = useState(() => Array<string>(6).fill(''))
  const ref = useRef<HTMLDivElement>(null)
  const focus = (i: number) => (ref.current?.children[i] as HTMLInputElement | undefined)?.focus()
  function change(i: number, value: string) {
    const input = value.replace(/\D/g, '').slice(0, 6)
    if (input.length === 6) i = 0
    const next = [...digits]
    if (input) next.splice(i, input.length, ...input)
    else next[i] = ''
    set(next.slice(0, 6))
    if (input) focus(Math.min(5, i + input.length))
    const code = next.slice(0, 6).join('')
    if (code.length === 6) {
      set(Array(6).fill(''))
      void session.join(code)
    }
  }
  return (
    <div className="digits" ref={ref} role="group" aria-label="Six-digit receive code">
      {digits.map((d, i) => (
        <input
          key={i}
          aria-label={'Code digit ' + (i + 1)}
          inputMode="numeric"
          maxLength={6}
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          value={d}
          onChange={(e) => change(i, e.target.value)}
          onFocus={(e) => e.target.select()}
          onPaste={(e) => {
            e.preventDefault()
            change(i, e.clipboardData.getData('text'))
          }}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !d && i) {
              e.preventDefault()
              change(i - 1, '')
              focus(i - 1)
            }
            if (e.key === 'ArrowLeft') focus(i - 1)
            if (e.key === 'ArrowRight') focus(i + 1)
          }}
        />
      ))}
    </div>
  )
}
function InviteBox() {
  const { invite } = useSession()
  const [qr, showQr] = useState(false)
  const [url, setUrl] = useState('')
  const [copied, setCopied] = useState('')
  const [rotating, setRotating] = useState(false)
  const now = useNow()
  const expired = !invite || now >= invite.expiresAt
  useEffect(() => {
    if (invite) {
      setUrl('')
      run(QR.toDataURL(invite.joinUrl, { margin: 3, width: 224 }).then(setUrl))
    }
  }, [invite])
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(text)
      setTimeout(() => setCopied(''), 1600)
    } catch {
      throw new Error('Copy unavailable. Select the code manually.')
    }
  }
  return (
    <article className="well share">
      <div className="row">
        <strong>Share Code</strong>
        <div className="group">
          {!expired && (
            <>
              <button className="icon" aria-label="Show QR code" onClick={() => showQr(true)}>
                <QrCode />
              </button>
              <button className="pill" onClick={() => run(copy(invite.code))}>
                {copied === invite.code ? (
                  <>
                    <Check size={14} />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy size={14} />
                    Copy
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
      {!expired ? (
        <div className="digits" aria-label={'Share code ' + invite.code}>
          {[...invite.code].map((digit, i) => (
            <span key={i}>{digit}</span>
          ))}
        </div>
      ) : (
        <p className="muted">Generate a fresh invite to pair another device.</p>
      )}
      <div className="row">
        <small>
          {!expired && (
            <>
              Expires in <time>{clock(invite.expiresAt - now)}</time>
            </>
          )}
        </small>
        <button
          className="quiet"
          disabled={rotating}
          onClick={() => {
            setRotating(true)
            run(session.rotate().finally(() => setRotating(false)))
          }}
        >
          <RefreshCw size={14} />
          {rotating ? 'Updating…' : 'New code'}
        </button>
      </div>
      {qr && !expired && (
        <Modal title="Scan to join" close={() => showQr(false)}>
          {url && <img className="qr" alt="Session QR code" src={url} />}
          <p className="muted">Scan with your camera, then approve the device here.</p>
          {new URL(invite.joinUrl).hostname === 'localhost' && (
            <small>Localhost links work on this computer only.</small>
          )}
          <button className="primary" onClick={() => run(copy(invite.joinUrl))}>
            <Link2 size={16} />
            {copied === invite.joinUrl ? 'Copied' : 'Copy invite link'}
          </button>
        </Modal>
      )}
    </article>
  )
}
function FileList() {
  const s = useSession()
  const [query, set] = useState('')
  const [sort, order] = useState('addedAt')
  const [saving, setSaving] = useState(false)
  const items = s.items.filter(
    (f) => s.items.length <= 4 || f.name.toLowerCase().includes(query.toLowerCase()),
  )
  if (sort === 'name') items.sort((a, b) => a.name.localeCompare(b.name))
  if (sort === 'size') items.sort((a, b) => b.size - a.size)
  async function all() {
    const self = session.peer
    setSaving(true)
    try {
      const batch = await chooseFolder()
      for (const item of items) {
        if (!self || session.peer !== self) break
        if (session.state.items.some((i) => i.id === item.id))
          await session.download(item, session.hostId, false, batch)
      }
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      {s.items.length > 4 && (
        <div className="row filters">
          <input value={query} placeholder="Search files" onChange={(e) => set(e.target.value)} />
          <select aria-label="Sort files" value={sort} onChange={(e) => order(e.target.value)}>
            <option value="addedAt">Date added</option>
            <option value="name">Name</option>
            <option value="size">Size</option>
          </select>
        </div>
      )}
      <div className="file-list">
        {!items.length && (
          <p className="muted">
            {query
              ? 'No matching files.'
              : s.host
                ? 'Add files to share with approved devices.'
                : 'Waiting for the sender to add files.'}
          </p>
        )}
        {items.map((f) => (
          <FileRow key={f.id} file={f} />
        ))}
      </div>
      {!s.host && items.length > 1 && (
        <button className="pill self-end" disabled={saving} onClick={() => run(all())}>
          <Download size={14} />
          Download all
        </button>
      )}
    </>
  )
}
function FileRow({ file: f }: { file: TransferItem }) {
  const { host, jobs } = useSession()
  const job = jobs[f.id],
    busy = job?.status === 'active'
  const ext = (f.name.includes('.') ? f.name.split('.').pop() : 'file')?.slice(0, 4).toUpperCase()
  const percent = Math.min(100, Math.round(((job?.progress ?? 0) * 100) / Math.max(1, f.size)))
  return (
    <div className="file-row">
      <span className={'tag ' + (ext === 'PDF' ? 'pdf' : '')}>{ext || 'FILE'}</span>
      <div className="min-w-0 flex-1">
        <div title={f.name} className="truncate file-name">
          {f.name}
        </div>
        {job && (
          <small>
            {job.status === 'done' ? 'Complete' : busy ? percent + '%' : 'Stopped'} ·{' '}
            {job.mode.toUpperCase()}
            {busy && job.speed > 0
              ? ' · ' +
                size(job.speed) +
                '/s · ' +
                clock((Math.max(f.size - job.progress, 0) / job.speed) * 1000)
              : ''}
          </small>
        )}
        {busy && <progress max="100" value={percent} />}
      </div>
      <time>{f.size === 0 && f.source === 'gdrive' ? 'Drive' : size(f.size)}</time>
      {host ? (
        <button className="icon" aria-label={'Remove ' + f.name} onClick={() => session.remove(f.id)}>
          <X />
        </button>
      ) : busy ? (
        <button className="icon" aria-label="Cancel transfer" onClick={() => session.cancel(f.id)}>
          <X />
        </button>
      ) : (
        <button
          className="icon accent"
          aria-label={'Download ' + f.name}
          onClick={() => run(session.download(f))}
        >
          <Download />
        </button>
      )}
    </div>
  )
}
function Devices({ manage }: { manage: () => void }) {
  const s = useSession()
  return (
    <div className="devices">
      {s.peers.map((p) => (
        <div className="row" key={p.peerId}>
          <div className="min-w-0">
            <strong className="block truncate">
              {p.deviceName}
              {p.peerId === session.peer?.peerId ? ' (you)' : ''}
            </strong>
            <small>
              {p.role === 'host' ? 'Sender' : 'Receiver'} ·{' '}
              {!p.online ? 'Offline' : s.direct.includes(p.peerId) ? 'Direct connection' : 'Online'}
            </small>
          </div>
          {s.host && p.role === 'guest' && (
            <button className="quiet danger" onClick={() => session.kick(p.peerId)}>
              Remove
            </button>
          )}
        </div>
      ))}
      {s.peers.length === 1 && <small>Waiting for another device to join.</small>}
      {s.activity.length > 0 && (
        <div className="stack">
          <strong>Recent transfers</strong>
          {s.activity
            .slice(-6)
            .reverse()
            .map((a, i) => (
              <small key={i}>
                {new Date(a.ts).toLocaleTimeString()} · {session.name(a.peerId)} ·{' '}
                {s.items.find((f) => f.id === a.itemId)?.name ?? 'Removed file'} · {a.status}
              </small>
            ))}
        </div>
      )}
      <button className="quiet danger self-start" onClick={manage}>
        <LogOut size={16} />
        {s.host ? 'End' : 'Leave'} session
      </button>
    </div>
  )
}
type Overlay =
  | 'Drive'
  | 'MEGA'
  | 'Session'
  | 'End session'
  | 'Leave session'
  | 'Receive instead'
  | 'Report'
function MegaPanel({ browse, close }: { browse: () => void; close: () => void }) {
  const s = useSession()
  const [link, setLink] = useState('')
  const [invalid, setInvalid] = useState('')
  const connected = s.phase === 'active' && s.peers.length > 1
  function sendLink() {
    const value = link.trim()
    try {
      const u = new URL(value)
      if (u.protocol !== 'https:' || (u.hostname !== 'mega.nz' && u.hostname !== 'www.mega.nz'))
        throw new Error()
    } catch {
      setInvalid('Enter a valid https://mega.nz/ link.')
      return
    }
    setInvalid('')
    run(
      session.note(value).then(() => {
        setLink('')
        close()
        session.showChat(true)
      }),
    )
  }
  return (
    <>
      <p>
        Paste a MEGA share link to send it over encrypted chat, or choose a file from your synced
        MEGAsync folder.
      </p>
      <div className="stack">
        <label className="search">
          <Link2 size={16} />
          <input
            type="url"
            placeholder="https://mega.nz/file/…"
            value={link}
            onChange={(e) => {
              setLink(e.target.value)
              if (invalid) setInvalid('')
            }}
          />
        </label>
        {invalid && <small className="danger">{invalid}</small>}
        <button className="primary" disabled={!connected || !link.trim()} onClick={sendLink}>
          <Link2 size={16} />
          Share MEGA link in chat
        </button>
        {!connected && (
          <small className="muted">Connect another device to send a MEGA link in chat.</small>
        )}
      </div>
      <div className="row">
        <button className="quiet" onClick={browse}>
          <FolderOpen size={16} />
          Browse synced files
        </button>
        <a className="pill" href="https://mega.nz/fm" target="_blank" rel="noopener noreferrer">
          Open MEGA
          <ArrowRight size={14} />
        </a>
      </div>
    </>
  )
}
export function App({ invite }: { invite?: string }) {
  const s = useSession()
  const [modal, show] = useState<Overlay>()
  const [drag, setDrag] = useState(false)
  const [busy, setBusy] = useState(false)
  const [scanned, setScanned] = useState(invite)
  const file = useRef<HTMLInputElement>(null),
    folder = useRef<HTMLInputElement>(null)
  const right = useRef<HTMLElement>(null)
  const receiving = !s.host && s.phase !== 'active'
  const active = s.phase === 'active'
  const onIdle = s.phase === 'idle'
  const showGuest = !s.host && active
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (session.peer) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    window.addEventListener('beforeunload', warn)
    const page = () => {
      if (session.peer) {
        void session.api
          .request(session.state.host ? '/end' : '/leave', {}, session.peer, { keepalive: true })
          .catch(() => {})
        session.reset()
      }
    }
    window.addEventListener('pagehide', page)
    return () => {
      window.removeEventListener('beforeunload', warn)
      window.removeEventListener('pagehide', page)
    }
  }, [])
  useEffect(() => {
    if (!active && modal && modal !== 'MEGA' && modal !== 'Drive') show(undefined)
  }, [active])
  useEffect(() => {
    if (s.host && s.phase === 'active' && matchMedia('(max-width:767px)').matches)
      right.current?.scrollIntoView({ behavior: 'smooth' })
  }, [s.phase, s.host])
  useEffect(() => {
    if (s.notice) show(undefined)
  }, [s.notice])
  const close = () => show(undefined)
  function select(files: File[]) {
    setScanned(undefined)
    run(session.add(files))
  }
  async function zip(files: File[]) {
    if (!files.length) return
    if (files.reduce((n, f) => n + f.size, 0) > 64 * 1024 ** 2 || files.length > 2000)
      throw new Error('For folders over 64 MB or 2,000 files, select a ZIP archive instead.')
    setBusy(true)
    try {
      const data: Record<string, Uint8Array> = Object.create(null)
      for (const entry of files) {
        const path = entry.webkitRelativePath
        if (!path || path.split('/').some((p) => p === '..' || p === '.'))
          throw new Error('Invalid file path.')
        data[path] = new Uint8Array(await entry.arrayBuffer())
      }
      select([
        new File(
          [new Uint8Array(zipSync(data, { level: 0 }))],
          files[0].webkitRelativePath.split('/')[0] + '.zip',
          { type: 'application/zip' },
        ),
      ])
    } finally {
      setBusy(false)
    }
  }
  function end() {
    show(s.host ? 'End session' : 'Leave session')
  }
  async function exit() {
    if (s.phase === 'idle') session.reset()
    else await session.leave()
    close()
  }
  const prompt = s.prompts[0]
  return (
    <div className="screen" onPointerDown={session.activity} onKeyDown={session.activity}>
      <div className="workspace">
        <Top manage={() => show('Session')} />
        {s.error && !modal && <ErrorText />}
        <main className="frame">
          <div className="left">
            {showGuest ? (
              <section className="card connected">
                <h2>Connected devices</h2>
                <ShieldCheck size={46} className="accent self-center" />
                <Devices manage={end} />
                <button className="quiet" onClick={() => show('Report')}>
                  Report session
                </button>
              </section>
            ) : (
              <>
                <section className="card files">
                  <div className="heading">
                    <h1>Files</h1>
                    <button
                      className="icon"
                      title="Add folder as ZIP"
                      aria-label="Add folder as ZIP"
                      onClick={() => folder.current?.click()}
                      disabled={busy || (!s.host && !onIdle)}
                    >
                      <FolderPlus />
                    </button>
                  </div>
                  <div
                    className={'drop ' + (drag ? 'drag' : '')}
                    onDragOver={(e) => {
                      e.preventDefault()
                      setDrag(true)
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false)
                    }}
                    onDrop={(e) => {
                      e.preventDefault()
                      setDrag(false)
                      select([...e.dataTransfer.files])
                    }}
                  >
                    <input
                      hidden
                      type="file"
                      multiple
                      aria-label="Select files to transfer"
                      ref={file}
                      onChange={(e) => {
                        select([...(e.target.files ?? [])])
                        e.target.value = ''
                      }}
                    />
                    <input
                      hidden
                      type="file"
                      multiple
                      ref={(el) => {
                        folder.current = el
                        el?.setAttribute('webkitdirectory', '')
                      }}
                      onChange={(e) => {
                        run(zip([...(e.target.files ?? [])]))
                        e.target.value = ''
                      }}
                    />
                    <button
                      className="upload"
                      disabled={busy || (!s.host && !onIdle)}
                      onClick={() => file.current?.click()}
                    >
                      <CloudUpload size={25} />
                      <span>{busy ? 'Preparing folder…' : 'Drag or select files'}</span>
                    </button>
                  </div>
                </section>
                <section className="card clouds">
                  <h2>Cloud services</h2>
                  <div className="providers">
                    <button disabled={!onIdle && !active} onClick={() => show('Drive')}>
                      <Triangle size={16} />
                      Drive{s.drive && <Check size={13} />}
                    </button>
                    <button disabled={!onIdle && !active} onClick={() => show('MEGA')}>
                      <Cloud size={18} />
                      MEGA
                    </button>
                  </div>
                </section>
              </>
            )}
          </div>
          <section className="card right" ref={right}>
            <div className="heading">
              <h2>{s.host ? 'Transfer' : 'Receive'}</h2>
              {onIdle && !s.host ? (
                <button
                  className="quiet"
                  onClick={() => {
                    setScanned(undefined)
                    void session.start()
                  }}
                >
                  Send
                </button>
              ) : s.host ? (
                <button className="quiet" onClick={() => show('Receive instead')}>
                  Receive
                </button>
              ) : active ? (
                <button className="quiet" onClick={end}>
                  Leave
                </button>
              ) : (
                <button className="quiet" onClick={() => run(exit())}>
                  Cancel
                </button>
              )}
            </div>
            {receiving ? (
              <section className="well receive">
                {onIdle ? (
                  scanned ? (
                    <>
                      <h3>Join session</h3>
                      <p>Ask the sender to approve this device.</p>
                      <button
                        className="primary"
                        onClick={() => {
                          void session.join(scanned)
                          setScanned(undefined)
                        }}
                      >
                        Request to join <ArrowRight size={17} />
                      </button>
                      <button className="quiet" onClick={() => setScanned(undefined)}>
                        Use a code instead
                      </button>
                    </>
                  ) : (
                    <>
                      <h3>Enter Code</h3>
                      <CodeInput />
                      <p>Type the 6-digit code from the sender to start downloading.</p>
                    </>
                  )
                ) : (
                  <>
                    <Clock3 size={28} className="accent" />
                    <h3>
                      {s.phase === 'pending'
                        ? 'Waiting for approval'
                        : s.phase === 'retrying'
                          ? 'Reconnecting…'
                          : 'Connecting…'}
                    </h3>
                    <p>
                      {s.phase === 'pending'
                        ? 'The sender needs to approve your device.'
                        : 'Keep this tab open.'}
                    </p>
                  </>
                )}
              </section>
            ) : (
              <>
                <FileList />
                {s.host && active && s.items.length > 0 && (
                  <small className="muted">Keep this tab open while devices download.</small>
                )}
                {s.host &&
                  (active ? (
                    <InviteBox />
                  ) : (
                    <div className="well receive">
                      {onIdle ? (
                        <button className="primary" onClick={() => void session.start()}>
                          Retry connection
                        </button>
                      ) : (
                        <p>{s.phase === 'retrying' ? 'Reconnecting…' : 'Creating session…'}</p>
                      )}
                    </div>
                  ))}
              </>
            )}
            {s.chat && <Chat />}
            <footer className="row">
              {active ? (
                <button className="quiet" onClick={() => show('Session')}>
                  <span className="dot active" />
                  {s.peers.length > 1 ? s.peers.length - 1 + ' paired' : 'Waiting for a device'}
                  <ChevronRight size={14} />
                </button>
              ) : (
                <span />
              )}
              <button
                className="chat-toggle"
                aria-expanded={s.chat}
                onClick={() => session.showChat(!s.chat)}
              >
                Chat{s.unread > 0 && <em>{s.unread}</em>}
              </button>
            </footer>
          </section>
        </main>
      </div>
      {modal && (
        <Modal title={modal} close={close}>
          {modal === 'Session' ? (
            <Devices manage={end} />
          ) : modal === 'Drive' ? (
            <Drive close={close} />
          ) : modal === 'MEGA' ? (
            <MegaPanel
              close={close}
              browse={() => {
                close()
                file.current?.click()
              }}
            />
          ) : modal === 'Report' ? (
            <>
              <p>What happened?</p>
              {['spam', 'illegal_content', 'harassment', 'other'].map((reason) => (
                <button
                  className="pill capitalize"
                  key={reason}
                  onClick={() =>
                    run(
                      session.request('/reports', { reason }).then(() => {
                        close()
                        session.set({ error: 'Report submitted.' })
                      }),
                    )
                  }
                >
                  {reason.replace('_', ' ')}
                </button>
              ))}
            </>
          ) : (
            <>
              <p>
                {s.host
                  ? 'This clears your transfer list and chat, and disconnects all devices.'
                  : 'This disconnects your device and clears your local chat.'}
              </p>
              <div className="row">
                <button className="quiet" onClick={close}>
                  Cancel
                </button>
                <button className="primary" onClick={() => run(exit())}>
                  {s.host ? 'End session' : 'Leave session'}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
      {prompt && (
        <Modal title="Device request" close={() => run(session.decide(prompt, false))}>
          <p>
            <strong>{prompt.deviceName}</strong> wants to join. Approving gives this device access to
            your shared files and chat.
          </p>
          <div className="row">
            <button className="quiet danger" onClick={() => run(session.decide(prompt, false))}>
              Decline
            </button>
            <button className="primary" onClick={() => run(session.decide(prompt, true))}>
              Approve
            </button>
          </div>
        </Modal>
      )}
      {s.warning && <SleepModal expiresAt={s.expiresAt} />}
      {s.notice && (
        <Modal title={s.notice.title} close={() => session.set({ notice: undefined })}>
          <p>{s.notice.message}</p>
          <button className="primary" onClick={() => session.set({ notice: undefined })}>
            OK
          </button>
        </Modal>
      )}
    </div>
  )
}
