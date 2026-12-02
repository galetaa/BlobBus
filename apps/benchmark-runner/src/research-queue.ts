import type { Bytes32, VerifiedRecord } from '@blobbus/protocol'
import type { QueueHead } from '@blobbus/scheduler'
import { CoreQueue } from './core-queue.js'
import type { SimEvent } from './core-model.js'

// The production admission SQL retains authenticated position evidence before
// testing predecessor/capacity. This mirror models that ordering explicitly.
export class ResearchQueue extends CoreQueue {
  readonly blocked = new Set<Bytes32>()
  readonly positions = new Map<string, Bytes32>()
  readonly available = new Map<string, number>()
  readonly applied = new Map<string, number>()
  readonly diagnosticApplied = new Map<string, number>()
  private readonly diagnosticAvailable = new Set<string>()
  private readonly consumerTips = new Map<string, { sequence: bigint; id: string }>()
  override offer(record: VerifiedRecord, at: number) {
    return this.events.get(record.eventId) ?? super.offer(record, at)
  }
  admitResearch(e: SimEvent, at: number) {
    if (e.accepted !== null) return 'DUPLICATE'
    const position = e.lane + '/' + e.sequence
    const evidence = this.positions.get(position)
    if (evidence && evidence !== e.id) this.blocked.add(e.lane)
    else this.positions.set(position, e.id)
    if (this.blocked.has(e.lane)) return 'SEQUENCE_CONFLICT'
    return super.admit(e, at)
  }
  override prefixes(): QueueHead[][] {
    return super.prefixes().filter((p) => !this.blocked.has(p[0]!.laneId))
  }
  makeAvailable(ids: readonly string[], at: number, verified: boolean) {
    for (const id of ids) {
      if (verified) {
        if (!this.available.has(id)) this.available.set(id, at)
      } else this.diagnosticAvailable.add(id)
    }
    return this.applyAvailable(at, verified)
  }
  applyAvailable(at: number, verified: boolean) {
    const candidates = [...this.events.values()]
      .filter((e) => (verified ? this.available.has(e.id) : this.diagnosticAvailable.has(e.id)) && e.finalized !== null)
      .sort((a, b) => a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : a.id.localeCompare(b.id))
    const output: string[] = []
    for (const e of candidates) {
      const target = verified ? this.applied : this.diagnosticApplied
      if (target.has(e.id) || this.blocked.has(e.lane)) continue
      const tip = this.consumerTips.get(e.lane)
      if (e.sequence !== (tip?.sequence ?? 0n) + 1n || (tip && e.parent !== tip.id)) continue
      this.consumerTips.set(e.lane, { sequence: e.sequence, id: e.id })
      target.set(e.id, at)
      output.push(e.id)
    }
    return output
  }
}
