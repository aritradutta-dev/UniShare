import { useEffect, useState } from 'react'
import { Folder, FilePlus, ChevronLeft, Search } from 'lucide-react'
import { exportsByMime } from '@unishare/shared/constants'
import type { TransferItem } from '@unishare/shared/protocol'
import { session, run, useSession } from './model.ts'
import { size, safeName } from './files.ts'

type DriveFile = {
  id: string
  name: string
  size?: string | number
  mimeType: string
  sizeBytes?: number
}
type Listing = { files: DriveFile[]; nextPageToken?: string }
const folderType = 'application/vnd.google-apps.folder'
const key = import.meta.env.VITE_GOOGLE_PICKER_KEY
const project = import.meta.env.VITE_GOOGLE_APP_ID
function makeItem(file: DriveFile): TransferItem {
  if (
    file.mimeType.startsWith('application/vnd.google-apps.') &&
    !Object.hasOwn(exportsByMime, file.mimeType)
  )
    throw new Error('Select a regular file, Doc, Sheet or presentation.')
  return {
    source: 'gdrive',
    id: file.id,
    size: Number(file.size ?? file.sizeBytes ?? 0),
    name: safeName(file.name),
    mimeType: file.mimeType,
    isFolder: false,
    addedAt: Date.now(),
  }
}
export function finishOAuth() {
  const q = new URLSearchParams(location.search)
  history.replaceState(null, '', '/oauth/google')
  if (window.opener) {
    window.opener.postMessage(
      { type: 'google', state: q.get('state'), code: q.get('code') },
      location.origin,
    )
    window.close()
  }
  document.body.textContent = 'Return to the original UniShare tab to continue.'
}
async function authorize() {
  const host = session.peer
  const popup = window.open('about:blank', 'unishare-google', 'popup,width=520,height=680')
  if (!popup) throw new Error('Allow pop-ups to connect Drive.')
  try {
    const { url, state } = await session.request<{ url: string; state: string }>('/drive/start', {})
    const code = await new Promise<string>((resolve, reject) => {
      function stop() {
        window.removeEventListener('message', listener)
        clearInterval(poll)
      }
      function listener(e: MessageEvent) {
        if (
          e.origin !== location.origin ||
          e.source !== popup ||
          e.data?.type !== 'google' ||
          e.data?.state !== state
        )
          return
        stop()
        if (e.data.code) resolve(e.data.code)
        else reject(new Error('Drive access cancelled.'))
      }
      const until = Date.now() + 600000
      const poll = setInterval(() => {
        if (popup.closed || Date.now() > until) {
          stop()
          reject(new Error('Drive sign-in was closed.'))
        }
      }, 1200)
      window.addEventListener('message', listener)
      popup.location.href = url
    })
    if (!host || session.peer !== host) return
    await session.request('/drive/connect', { code, state })
    if (host === session.peer) session.set({ drive: true })
  } finally {
    popup.close()
  }
}
async function picker(onPick: (files: DriveFile[]) => void) {
  const google = window as unknown as {
    gapi: { load: (module: string, ready: () => void) => void }
    google: { picker: any }
  }
  if (!google.gapi)
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = 'https://apis.google.com/js/api.js'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('Unable to load Google Picker.'))
      document.head.append(script)
    })
  await new Promise<void>((resolve) => google.gapi.load('picker', resolve))
  const { accessToken } = await session.request<{ accessToken: string }>('/drive/picker')
  const p = google.google.picker
  new p.PickerBuilder()
    .enableFeature(p.Feature.MULTISELECT_ENABLED)
    .setDeveloperKey(key)
    .setAppId(project)
    .setOrigin(location.origin)
    .setOAuthToken(accessToken)
    .addView(new p.DocsView().setIncludeFolders(true))
    .setCallback((data: { action: string; docs: DriveFile[] }) => {
      if (data.action === 'picked') onPick(data.docs)
    })
    .build()
    .setVisible(true)
}
export function Drive({ close }: { close: () => void }) {
  const { drive, phase } = useSession()
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<'checking' | 'ready' | 'unconfigured' | 'error'>('checking')
  const [folders, setFolders] = useState([{ id: 'root', name: 'My Drive' }])
  const [list, setList] = useState<Listing>({ files: [] })
  const [query, setQuery] = useState('')
  const current = folders.at(-1)!
  useEffect(() => {
    let alive = true
    fetch(session.api.base + '/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { drive?: boolean } | null) => {
        if (!alive) return
        if (typeof data?.drive === 'boolean') setStatus(data.drive ? 'ready' : 'unconfigured')
        else setStatus('error')
      })
      .catch(() => {
        if (alive) setStatus('error')
      })
    return () => {
      alive = false
    }
  }, [])
  async function load(page?: string) {
    setLoading(true)
    try {
      const q = new URLSearchParams({ folder: current.id })
      if (page) q.set('page', page)
      const next = await session.request<Listing>('/drive/files?' + q)
      setList((prev) => ({ ...next, files: page ? [...prev.files, ...next.files] : next.files }))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    if (drive) {
      setQuery('')
      run(load())
    }
  }, [drive, current.id])
  const self = session.peer
  function pick(files: DriveFile[]) {
    if (!self || session.peer !== self || !session.state.drive) return
    try {
      session.addDrive(files.map(makeItem))
      close()
    } catch (e) {
      session.fail(e)
    }
  }
  if (!drive) {
    if (status === 'unconfigured')
      return (
        <>
          <p>
            Google Drive is not configured on this server yet. Add the{' '}
            <code>GOOGLE_CLIENT_ID</code>, <code>GOOGLE_CLIENT_SECRET</code>, and{' '}
            <code>TOKEN_ENCRYPTION_KEY</code> secrets to the Cloudflare Worker (with redirect URI{' '}
            <code>{location.origin}/oauth/google</code>) and try again.
          </p>
          <button className="quiet" onClick={close}>
            Close
          </button>
        </>
      )
    if (status === 'error')
      return (
        <>
          <p>Could not check Google Drive status. Make sure the server is reachable and try again.</p>
          <button className="quiet" onClick={close}>
            Close
          </button>
        </>
      )
    return (
      <>
        <p>Choose files from Google Drive. Only the items you add to the transfer list are shared.</p>
        {phase === 'idle' ? (
          <button
            disabled={status === 'checking' || loading}
            className="primary"
            onClick={() => {
              setLoading(true)
              run(session.start({ allowEmpty: true }).finally(() => setLoading(false)))
            }}
          >
            {status === 'checking'
              ? 'Checking Google Drive…'
              : loading
                ? 'Starting session…'
                : 'Start session to connect Drive'}
          </button>
        ) : (
          <button
            disabled={phase !== 'active' || loading}
            className="primary"
            onClick={() => {
              setLoading(true)
              run(authorize().finally(() => setLoading(false)))
            }}
          >
            {loading
              ? 'Waiting for Google…'
              : phase === 'active'
                ? 'Connect Google Drive'
                : 'Connecting to UniShare…'}
          </button>
        )}
      </>
    )
  }
  return (
    <>
      {key && project && (
        <button
          className="primary"
          onClick={() => {
            close()
            run(picker(pick))
          }}
        >
          Open Google Picker
        </button>
      )}
      <div className="row">
        <button disabled={folders.length === 1} onClick={() => setFolders(folders.slice(0, -1))}>
          <ChevronLeft size={16} />
          {current.name}
        </button>
        <button
          className="danger"
          onClick={() =>
            run(
              session.api
                .request('/drive/disconnect', undefined, session.peer, { method: 'DELETE' })
                .then(() => {
                  session.set({
                    drive: false,
                    items: session.state.items.filter((i) => i.source !== 'gdrive'),
                  })
                  close()
                }),
            )
          }
        >
          Disconnect
        </button>
      </div>
      <label className="search">
        <Search size={16} />
        <input placeholder="Search files" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="stack overflow-auto">
        {list.files
          .filter((f) => f.name.toLowerCase().includes(query.toLowerCase()))
          .map((f) => (
            <button
              className="file-row"
              key={f.id}
              onClick={() => (f.mimeType === folderType ? setFolders([...folders, f]) : pick([f]))}
            >
              {f.mimeType === folderType ? <Folder /> : <FilePlus />}
              <span className="truncate">{f.name}</span>
              <small>{f.size && size(Number(f.size))}</small>
            </button>
          ))}
        {!list.files.length && (
          <p className="muted">
            {loading
              ? 'Loading…'
              : key && project
                ? 'No files authorized in this folder. Use Google Picker to grant access.'
                : 'No authorized files here. Google Picker needs a key and project number in the web app settings.'}
          </p>
        )}
        {list.nextPageToken && <button onClick={() => run(load(list.nextPageToken))}>More files</button>}
      </div>
    </>
  )
}
