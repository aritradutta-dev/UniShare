import { useStore } from 'zustand'
import { API } from './api.ts'
import { Session } from './session.ts'
export const session = new Session(
  new API(
    import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:8787' : location.origin),
  ),
)
export const useSession = () => useStore(session.store)
export function run(promise: Promise<unknown>) {
  void promise.catch(session.fail)
}
export function clock(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')
}
