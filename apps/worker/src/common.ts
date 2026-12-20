import { ZodError } from 'zod'

export interface Env {
  SESSION_DO: DurableObjectNamespace
  CODE_LOCK_DO: DurableObjectNamespace
  DB: D1Database
  ANALYTICS?: AnalyticsEngineDataset
  APP_ORIGIN: string
  SESSION_IDLE_WARN_MS: string
  SESSION_IDLE_KILL_MS: string
  RELAY_SESSION_CAP_BYTES: string
  B2_ENDPOINT: string
  B2_BUCKET: string
  B2_KEY_ID?: string
  B2_APP_KEY?: string
  CF_TURN_TOKEN_ID?: string
  CF_TURN_API_TOKEN?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  TOKEN_ENCRYPTION_KEY?: string
  REPORT_SALT?: string
  ADMIN_TOKEN?: string
  RELAY_HOST_TOKEN?: string
}
export class Failure extends Error {
  status: number
  constructor(status: number, error: string) {
    super(error)
    this.status = status
  }
}
export function check(condition: unknown, status: number, error: string): asserts condition {
  if (!condition) throw new Failure(status, error)
}
export function failure(e: unknown) {
  if (e instanceof Failure) return Response.json({ error: e.message }, { status: e.status })
  if (e instanceof ZodError || e instanceof SyntaxError)
    return Response.json({ error: 'invalid_input' }, { status: 400 })
  console.error('Unhandled worker error', e instanceof Error ? e.name : 'unknown')
  return Response.json({ error: 'internal_error' }, { status: 500 })
}
export function metric(env: Env, name: string, n = 1) {
  env.ANALYTICS?.writeDataPoint({ blobs: [name], doubles: [n] })
}
export function stub(ns: DurableObjectNamespace, name: string) {
  return ns.get(ns.idFromName(name))
}
export const json = Response.json.bind(Response)
