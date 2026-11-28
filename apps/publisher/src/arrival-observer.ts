import { performance } from 'node:perf_hooks'
import type { Pool, PoolClient, Notification } from 'pg'
import {
  coldPredictor,
  observeBin,
  observeHead,
  type Predictor,
} from '@blobbus/scheduler'
import type { CallRpc } from '@blobbus/chain'
import type { Bytes32 } from '@blobbus/protocol'

export class ArrivalObserver {
  private client: PoolClient | null = null
  private state = coldPredictor()
  private originMs = 0
  private openBin = 0
  private pendingBytes = 0n
  private wake: (() => void) | undefined
  private wokenSinceTick = false
  constructor(
    private readonly db: Pool,
    private readonly ctx: string,
    private readonly clock = () => performance.now(),
  ) {}
  private reset() {
    this.state = coldPredictor()
    this.originMs = this.clock()
    this.openBin = 0
    this.pendingBytes = 0n
  }
  private advance() {
    const index = Math.floor((this.clock() - this.originMs) / 1000)
    if (index - this.openBin > 4096) {
      this.reset()
      return
    }
    while (this.openBin < index) {
      this.state = observeBin(
        this.state,
        BigInt(this.openBin++),
        this.pendingBytes,
      )
      this.pendingBytes = 0n
    }
  }
  private notification = (n: Notification) => {
    if (n.channel === 'bb_scheduler_flush' && n.payload === this.ctx) {
      this.wokenSinceTick = true
      this.wake?.()
      return
    }
    if (n.channel !== 'bb_queue_arrival' || !n.payload) return
    const [ctx, raw, eventId, ...extra] = n.payload.split('|')
    if (
      ctx !== this.ctx ||
      extra.length ||
      !raw ||
      !/^\d{3,4}$/.test(raw) ||
      !eventId ||
      !/^[0-9a-f]{64}$/.test(eventId)
    )
      return
    const bytes = Number(raw)
    if (bytes < 544 || bytes > 8736 || (bytes - 544) % 32 !== 0) return
    this.advance()
    this.pendingBytes += BigInt(bytes)
    this.wokenSinceTick = true
    this.wake?.()
  }
  async connect() {
    if (this.client) return
    const c = await this.db.connect()
    const lost = () => {
      if (this.client !== c) return
      this.client = null
      this.reset()
      c.removeListener('notification', this.notification)
      c.removeListener('end', lost)
      c.removeListener('error', lost)
      c.release(true)
    }
    this.reset()
    this.client = c
    c.on('error', lost)
    c.on('end', lost)
    c.on('notification', this.notification)
    try {
      await c.query('LISTEN bb_queue_arrival')
      await c.query('LISTEN bb_scheduler_flush')
    } catch (e) {
      lost()
      throw e
    }
  }
  startTick() {
    this.wokenSinceTick = false
  }
  async sleep(ms: number) {
    if (this.wokenSinceTick || ms <= 0) return
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.wake = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.wake = finish
    })
  }
  async sample(
    head: { number: bigint; hash: Bytes32 },
    exec: bigint,
    blob: bigint,
    rpc: CallRpc,
  ): Promise<Predictor> {
    if (!this.client) return coldPredictor()
    const old = this.state.lastHead
    let stillCanonical = true
    if (old && old.hash !== head.hash) {
      const historical = await rpc('eth_getBlockByNumber', [
        '0x' + old.number.toString(16),
        false,
      ])
      stillCanonical =
        old.number < head.number &&
        historical !== null &&
        typeof historical === 'object' &&
        'hash' in historical &&
        historical.hash === old.hash
    }
    if (!this.client) return coldPredictor()
    if (!stillCanonical) this.reset()
    this.advance()
    this.state = observeHead(this.state, head, exec, blob, true)
    return this.state
  }
  close() {
    const c = this.client
    this.client = null
    this.wake?.()
    if (c) {
      c.removeListener('notification', this.notification)
      c.release(true)
    }
  }
}
