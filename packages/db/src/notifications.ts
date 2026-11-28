import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { Client, type Pool, type Notification } from 'pg'
import { checkApiGrant } from './api-grant.js'
import { dbBytes } from './transaction.js'

// BB-1 v1 operational defaults, per service process and app context.
export const notificationLimits = Object.freeze({
  buffer: 1000,
  perPrincipal: 4,
  heartbeatMs: 15000,
  authCheckMs: 3000,
})
const references = {
  event_changed: ['event', 'eventId'],
  lane_blocked: ['lane', 'laneId'],
  checkpoint_changed: ['checkpoint', 'checkpointId'],
  delivery_ready: ['lane', 'laneId'],
  operation_changed: ['operation', 'operationId'],
  system_halted: ['system', 'appId'],
} as const
type Kind = keyof typeof references
type Notice = {
  n: number
  id: string
  kind: Kind
  ref: string
  revision: string
  occurredAt: string
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const digest = /^0x[0-9a-f]{64}$/
export class NotificationHub {
  private readonly key = randomBytes(32)
  private readonly slots: (Notice | undefined)[] = new Array(
    notificationLimits.buffer,
  )
  private readonly channel: string
  private client: Client | undefined
  private disconnect: (() => void) | undefined
  private starting: Promise<void> | undefined
  private closed = false
  private high = 0
  private floor = 1
  private readonly listeners = new Set<() => void>()
  constructor(
    private db: Pool,
    private auth: Pool,
    private store: 'reader' | 'publisher',
    private ctx: string,
    readonly appId: string,
  ) {
    this.channel = 'bb_' + store + '_hints'
  }
  get position() {
    return this.high
  }
  retained(position: number) {
    return position >= this.floor - 1 && position <= this.high
  }
  subscribe(wake: () => void) {
    this.listeners.add(wake)
    return () => {
      this.listeners.delete(wake)
    }
  }
  private wake() {
    for (const listener of this.listeners) listener()
  }
  private receive = (msg: Notification) => {
    if (
      msg.channel !== this.channel ||
      !msg.payload ||
      msg.payload.length > 512
    )
      return
    let data: unknown
    try {
      data = JSON.parse(msg.payload)
    } catch {
      return
    }
    if (!Array.isArray(data) || data.length !== 4 || data[0] !== this.ctx)
      return
    const [, kind, ref, revision] = data
    if (
      typeof kind !== 'string' ||
      !Object.hasOwn(references, kind) ||
      typeof ref !== 'string' ||
      typeof revision !== 'string' ||
      !/^(0|[1-9][0-9]{0,19})$/.test(revision)
    )
      return
    if (
      kind === 'system_halted'
        ? ref !== this.ctx
        : !(kind === 'operation_changed' ? uuid : digest).test(ref)
    )
      return
    const n = ++this.high
    this.slots[n % notificationLimits.buffer] = {
      n,
      id: randomUUID(),
      kind: kind as Kind,
      ref,
      revision,
      occurredAt: new Date().toISOString(),
    }
    this.floor = Math.max(this.floor, n - notificationLimits.buffer + 1)
    this.wake()
  }
  async start() {
    if (this.closed) throw new Error('DEPENDENCY_UNAVAILABLE')
    if (this.starting) return this.starting
    if (this.client) return
    this.starting = this.connect()
    try {
      await this.starting
    } finally {
      this.starting = undefined
    }
  }
  private async connect() {
    // LISTEN has a session lifetime. Never occupy a worker's query-pool slot.
    const c = new Client(this.db.options)
    await c.connect()
    if (this.closed) {
      await c.end()
      throw new Error('DEPENDENCY_UNAVAILABLE')
    }
    this.client = c
    const lost = () => {
      if (this.client !== c) return
      this.client = undefined
      c.removeListener('notification', this.receive)
      c.removeListener('end', lost)
      c.removeListener('error', lost)
      this.disconnect = undefined
      void c.end().catch(() => {})
      // Leave a hole: every existing connection must refresh, even if no notices were buffered.
      this.floor = ++this.high + 1
      this.slots.fill(undefined)
      this.wake()
    }
    this.disconnect = lost
    c.on('notification', this.receive)
    c.on('end', lost)
    c.on('error', lost)
    try {
      await c.query('LISTEN ' + this.channel)
    } catch (error) {
      lost()
      throw error
    }
  }
  close() {
    this.closed = true
    this.wake()
    this.disconnect?.()
  }
  get available() {
    return !this.closed && this.client !== undefined
  }
  async scope(bearer: string | undefined, recordUsage: boolean) {
    const principal = await checkApiGrant(
      this.auth,
      bearer,
      this.appId,
      undefined,
      'events:read',
      recordUsage,
    )
    if (principal.error) throw new Error(principal.error)
    const result = await this.auth.query(
      `SELECT encode(producer,'hex') producer,producer_epoch::text epoch,service_class::text permission
       FROM control.principal_grants g JOIN control.active_intake_keys k ON k.key_id=g.principal_id
       WHERE principal_id=$1 AND app_id=$2 AND action='events:read'
       UNION ALL SELECT encode(producer,'hex'),producer_epoch::text,'checkpoint/'||encode(stream_id,'hex')
       FROM control.checkpoint_grants g JOIN control.active_intake_keys k ON k.key_id=g.principal_id
       WHERE principal_id=$1 AND app_id=$2 ORDER BY 1,2,3`,
      [principal.id, dbBytes(this.appId)],
    )
    const grants = new Set<string>(),
      lanes = new Set<string>()
    for (const row of result.rows) {
      const lane = row.producer + '/' + row.epoch
      grants.add(lane + '/' + row.permission)
      if (!row.permission.startsWith('checkpoint/')) lanes.add(lane)
    }
    if (!lanes.size) throw new Error('SCOPE_DENIED')
    const binding = createHash('sha256')
      .update(JSON.stringify([principal.id, ...grants]))
      .digest('hex')
    return { id: principal.id, binding, grants, lanes }
  }
  private cursor(id: string, binding: string) {
    return (
      id +
      '.' +
      createHmac('sha256', this.key)
        .update(binding + '/' + id)
        .digest('base64url')
    )
  }
  resume(token: string, binding: string) {
    if (token.length === 80) {
      const id = token.slice(0, 36)
      if (this.cursor(id, binding) === token) {
        const found = this.slots.find((h) => h?.id === id)
        if (found) return found.n
      }
    }
    throw new Error('SSE_RESYNC_REQUIRED')
  }
  async batch(
    after: number,
    scope: Awaited<ReturnType<NotificationHub['scope']>>,
  ) {
    if (!this.available || !this.retained(after))
      throw new Error('SSE_RESYNC_REQUIRED')
    const end = Math.min(this.high, after + 64)
    const input: Notice[] = []
    for (let n = after + 1; n <= end; n++)
      input.push(this.slots[n % notificationLimits.buffer]!)
    const refs = input
      .filter((h) => h.kind !== 'system_halted')
      .map((h) =>
        h.ref.startsWith('0x')
          ? dbBytes(h.ref)
          : Buffer.from(h.ref.replaceAll('-', ''), 'hex'),
      )
    // LISTEN is a wakeup channel. Resolve references and their grants from the owning DB;
    // neither a notification sender nor the wire payload can supply the scope.
    const allowed = new Set<string>()
    if (refs.length) {
      const result = await this.db.query(
        `SELECT family,encode(ref,'hex') ref,encode(producer,'hex') producer,producer_epoch::text epoch,
        encode(stream_id,'hex') stream,service_class FROM ${this.store}.notification_targets WHERE context_id=$1 AND ref=ANY($2::bytea[])`,
        [this.ctx, refs],
      )
      for (const r of result.rows) {
        const lane = r.producer + '/' + r.epoch
        const visible =
          r.family === 'event'
            ? scope.grants.has(lane + '/' + r.service_class)
            : this.store === 'publisher' &&
                (r.family === 'operation' || r.family === 'checkpoint')
              ? scope.lanes.has(lane) &&
                scope.grants.has(lane + '/checkpoint/' + r.stream)
              : scope.lanes.has(lane)
        if (visible) allowed.add(r.family + '/' + r.ref)
      }
    }
    let halted = false
    if (input.some((h) => h.kind === 'system_halted')) {
      const query =
        this.store === 'reader'
          ? 'SELECT 1 FROM reader.scan_cursors WHERE context_id=$1 AND halted_reason IS NOT NULL'
          : 'SELECT 1 FROM publisher.sender_budgets b JOIN publisher.signer_accounts a ON a.id=b.account_id WHERE b.context_id=$1 AND a.paused_reason IS NOT NULL'
      halted = Boolean((await this.db.query(query, [this.ctx])).rowCount)
    }
    const events = input.flatMap((h) => {
      const [family, field] = references[h.kind]
      if (
        family === 'system'
          ? !halted
          : !allowed.has(
              family +
                '/' +
                (family === 'operation'
                  ? h.ref.replaceAll('-', '')
                  : h.ref.slice(2)),
            )
      )
        return []
      return [
        {
          id: this.cursor(h.id, scope.binding),
          kind: h.kind,
          data: {
            [field]: family === 'system' ? this.appId : h.ref,
            revision: h.revision,
            occurredAt: h.occurredAt,
          },
        },
      ]
    })
    return { end, events }
  }
}
