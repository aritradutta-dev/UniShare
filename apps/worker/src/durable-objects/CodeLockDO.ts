import { CODE_TTL } from '@unishare/shared/constants'
import { json } from '../common.ts'
type Claim = { sessionId: string; binding: string; expiresAt: number; alias?: string; failures: number }

export class CodeLockDO {
  ctx: DurableObjectState
  constructor(ctx: DurableObjectState) {
    this.ctx = ctx
  }
  async fetch(req: Request) {
    const op = new URL(req.url).pathname
    const body = await req.json<Claim & { ticket: string; limit: number }>()
    const store = this.ctx.storage,
      kv = store.kv,
      now = Date.now()
    // Reserve first to avoid a burst of parallel lookups racing the failure counter.
    if (op === '/reserve' || op === '/refund') {
      let tickets = (kv.get<{ id: string; until: number }[]>('tickets') ?? []).filter(
        (t) => t.until > now,
      )
      if (op === '/reserve') {
        if (tickets.length >= body.limit) return json({ error: 'rate_limited' }, { status: 429 })
        tickets.push({ id: body.ticket, until: now + CODE_TTL })
      } else tickets = tickets.filter((t) => t.id !== body.ticket)
      kv.put('tickets', tickets)
      if (op === '/reserve') await store.setAlarm(now + CODE_TTL)
      return new Response(null, { status: 204 })
    }
    const current = kv.get<Claim>('claim')
    const live = current && current.expiresAt > now
    if (op === '/claim') {
      if (live) return new Response(null, { status: 409 })
      kv.put('claim', { ...body, failures: 0 })
      await store.setAlarm(body.expiresAt)
      return new Response(null, { status: 204 })
    }
    if (!live || !current || current.failures >= 5 || (body.binding && current.binding !== body.binding))
      return json({ error: 'invalid_invite' }, { status: 404 })
    if (op === '/lookup') return json(current)
    if (op === '/fail') {
      current.failures++
      kv.put('claim', current)
      return json({ locked: current.failures >= 5 })
    }
    return new Response(null, { status: 404 })
  }
  async alarm() {
    const { kv } = this.ctx.storage
    const until =
      kv.get<Claim>('claim')?.expiresAt ?? kv.get<{ until: number }[]>('tickets')?.at(-1)?.until ?? 0
    if (until > Date.now()) await this.ctx.storage.setAlarm(until)
    else {
      kv.delete('claim')
      kv.delete('tickets')
    }
  }
}
