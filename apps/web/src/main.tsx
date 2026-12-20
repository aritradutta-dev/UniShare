import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { finishOAuth } from './Drive.tsx'
import './theme.css'
if (location.pathname === '/oauth/google') finishOAuth()
else {
  const invite = location.pathname.match(/^\/j\/([\w-]{43})\/?$/)?.[1]
  if (invite) history.replaceState(null, '', '/')
  createRoot(document.getElementById('root')!).render(<App invite={invite} />)
}
