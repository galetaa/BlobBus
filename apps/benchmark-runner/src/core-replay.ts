import type { ApplicationManifest } from '@blobbus/config'
import { checkpointReplay, restoreReplay, type ReplayMaterial } from './replay-checkpoint.js'
import { registryBatch, type RegistryBatch } from '@blobbus/chain'
import { address, bytes32, type VerifiedRecord } from '@blobbus/protocol'
import {
  coldPredictor,
  observeBin,
  observeHead,
  type FairState,
} from '@blobbus/scheduler'
import type { PackingOptions } from './baselines.js'
import { initialScore } from './amfs.js'
import { digest } from './plan.js'
import { CoreQueue } from './core-queue.js'
import {
  ModeledSender,
  modeledGas,
  type Model,
  type Study,
  type Header,
  type SimAttempt,
  type SimEvent,
  type WriteRecord,
} from './core-model.js'
import { selectPreset, decidePreset, type Preset } from './presets.js'

type Due = { at: number; event: SimEvent; stage: 'offer' | 'admit' | 'retry' }
class Calendar {
  private readonly timestamps: number[] = []
  private readonly rows = new Map<number, Due[]>()
  get first() {
    return this.timestamps[0] ?? Infinity
  }
  add(due: Due) {
    const existing = this.rows.get(due.at)
    if (existing) {
      existing.push(due)
      return
    }
    this.rows.set(due.at, [due])
    let i = this.timestamps.length
    this.timestamps.push(due.at)
    while (i) {
      const p = (i - 1) >> 1
      if (this.timestamps[p]! <= due.at) break
      this.timestamps[i] = this.timestamps[p]!
      i = p
    }
    this.timestamps[i] = due.at
  }
  pop(at: number) {
    if (this.first !== at) return []
    const rows = this.rows.get(at)!
    this.rows.delete(at)
    const last = this.timestamps.pop()!
    if (this.timestamps.length) {
      let i = 0
      while (i * 2 + 1 < this.timestamps.length) {
        let child = i * 2 + 1
        if (
          child + 1 < this.timestamps.length &&
          this.timestamps[child + 1]! < this.timestamps[child]!
        )
          child++
        if (this.timestamps[child]! >= last) break
        this.timestamps[i] = this.timestamps[child]!
        i = child
      }
      this.timestamps[i] = last
    }
    return rows
  }
}
export class CoreReplay {
  readonly queue: CoreQueue
  readonly sender: ModeledSender
  private readonly calendar = new Calendar()
  private tick = 0
  private head = 0
  private rpc: SimAttempt | null = null
  private wake = Infinity
  private binBytes = 0n
  private predict = coldPredictor()
  private fair: FairState
  private score = initialScore()
  private cachedBatch: RegistryBatch | null = null
  private dispatched = 0
  private included = 0
  private applied = 0
  private stopped = false
  private previousOffer = -1
  private readonly refusalCounts: Record<string, number> = {}
  constructor(
    private readonly plan: Study,
    private readonly model: Model,
    private readonly trace: Header[],
    private readonly preset: Preset,
    grants: readonly string[],
    weights: readonly number[],
    private readonly blobExecutionGas: bigint,
    private readonly write: WriteRecord,
    private readonly tuning: Omit<PackingOptions, 'nowMs'> = {},
  ) {
    this.queue = new CoreQueue(plan)
    this.sender = new ModeledSender(plan, model)
    this.fair = {
      round: 0n,
      cursor: null,
      accounts: [...new Set(grants)].map((p, i) => ({
        producer: address(p),
        weight: weights[i % weights.length]!,
        deficit: 0,
        lastCreditedRound: -1n,
        lastLane: null,
      })),
    }
  }
  checkpoint(material?: ReplayMaterial): Buffer {
    return checkpointReplay('core', this, this.calendar, material)
  }
  async restore(snapshot: Uint8Array, application: ApplicationManifest, material?: ReplayMaterial) {
    if (this.tick !== 0 || this.previousOffer !== -1) throw Error('REPLAY_RESTORE_REQUIRES_FRESH_ENGINE')
    await restoreReplay('core', this, this.calendar, snapshot, application, material)
  }
  offer(record: VerifiedRecord, at: number) {
    if (this.stopped) throw Error('OFFER_AFTER_STOP')
    if (
      at < this.previousOffer ||
      at >= this.plan.timeline.warmup + this.plan.timeline.steady
    )
      throw Error('OUT_OF_ORDER_OFFER')
    this.advance(at - 1)
    this.previousOffer = at
    this.calendar.add({
      at,
      event: this.queue.offer(record, at),
      stage: 'offer',
    })
  }
  progress() {
    return {
      accepted: this.queue.used + this.applied,
      refusalAttempts: Object.values(this.refusalCounts).reduce(
        (a, b) => a + b,
        0,
      ),
      dispatched: this.dispatched,
      included: this.included,
      finalized: this.applied,
      applied: this.applied,
      ...this.sender.outstanding(),
    }
  }
  stop(at: number) {
    this.advance(at - 1)
    this.stopped = true
    this.write('STOPPING', { at })
  }
  advance(end: number) {
    while (true) {
      const at = Math.min(
        this.tick,
        this.trace[this.head]?.observedAtMs ?? Infinity,
        this.calendar.first,
        this.rpc?.rpcAt ?? Infinity,
        this.wake,
      )
      if (at > end) break
      const header = this.trace[this.head]
      const tick = at === this.tick
      const woken = at === this.wake
      if (woken) this.wake = Infinity
      if (tick) {
        this.tick += this.model.schedulerTickMs
        if (at > 0) {
          this.predict = observeBin(
            this.predict,
            BigInt(at / 1000 - 1),
            this.binBytes,
          )
          this.binBytes = 0n
        }
      }
      if (header?.observedAtMs === at) {
        this.head++
        this.sender.observe(
          header,
          (tx) => {
            this.included += tx.eventIds.length
            for (const id of tx.eventIds)
              this.queue.events.get(id)!.included = at
            this.write('INCLUDED', {
              at,
              nonce: tx.nonce,
              block: header.number,
              blockHash: header.blockHash,
              gasUsed: tx.gas,
              actualWei: tx.actual,
            })
          },
          (tx) => {
            this.applied += tx.eventIds.length
            for (const id of tx.eventIds)
              this.queue.settle(this.queue.events.get(id)!, at)
            this.write('FINALIZED', {
              at,
              nonce: tx.nonce,
              includedBlock: tx.includedBlock,
              finalityAnchor: header.blockHash,
              actualWei: tx.actual,
            })
          },
        )
        const quote = this.sender.quote(header)
        this.predict = observeHead(
          this.predict,
          { number: BigInt(header.number), hash: bytes32(header.blockHash) },
          quote.executionPrice,
          quote.blobBaseFee,
          true,
        )
      }
      if (this.rpc?.rpcAt === at) {
        this.dispatched += this.rpc.eventIds.length
        for (const id of this.rpc.eventIds) this.queue.events.get(id)!.rpc = at
        this.write('RPC_ACCEPTED', {
          at,
          nonce: this.rpc.nonce,
          batchHash: this.rpc.batchHash,
        })
        this.rpc = null
      }
      const due = this.calendar.pop(at)
      let accepted = false
      for (const d of due) {
        if (this.stopped || d.stage === 'offer') continue
        if (d.stage === 'retry') d.event.retries++
        const e = d.event,
          reason = this.queue.admit(e, at)
        if (reason) {
          e.lastRefusal = reason
          this.refusalCounts[reason] = (this.refusalCounts[reason] ?? 0) + 1
          const retry = e.retries < this.model.maxRetriesPerEvent
          this.write('REFUSAL', { at, eventId: e.id, reason, retry })
          if (retry) {
            const delay = Math.min(
              this.model.retryCapMs,
              this.model.retryBaseMs * 2 ** e.retries,
            )
            this.calendar.add({
              at: at + delay + this.model.admissionCommitDelayMs,
              event: e,
              stage: 'retry',
            })
          } else this.queue.material.delete(e.id)
        } else {
          accepted = true
          this.binBytes += BigInt(e.marginalBytes)
          this.write('ACCEPTED', {
            at,
            eventId: e.id,
            deadline: e.deadline,
            retries: e.retries,
          })
        }
      }
      for (const d of due) {
        if (d.stage !== 'offer') continue
        this.write('OFFER', {
          at,
          eventId: d.event.id,
          cohort: d.event.cohort,
          producer: d.event.producer,
          lane: d.event.lane,
          sequence: d.event.sequence,
          marginalBytes: d.event.marginalBytes,
        })
        if (!this.stopped)
          this.calendar.add({
            at: at + this.model.admissionCommitDelayMs,
            event: d.event,
            stage: 'admit',
          })
      }
      if (
        !this.stopped &&
        (tick || header?.observedAtMs === at || woken || accepted)
      )
        this.decide(at)
    }
  }
  private decide(at: number) {
    if (this.sender.busy) return
    const head = this.sender.observed
    if (!head || !this.queue.used) return
    const prefixes = this.queue.prefixes()
    if (!prefixes.length) return
    const selected = selectPreset(this.preset, {
      ...this.tuning,
      prefixes,
      nowMs: at,
      fair: this.fair,
      score: this.score,
      guardMs: this.plan.resources.guardMs,
      normalReservePercent: this.plan.resources.normalReservePercent,
    })
    if (selected.scoring) this.score = selected.scoring.state
    const c = selected.candidate
    if (!c.records.length) {
      if (selected.fair) this.fair = selected.fair.state
      this.write('DECISION', {
        at,
        action: c.reason === 'WAIT' ? 'WAIT' : 'EMPTY',
        reason: c.reason,
        head: head.blockHash,
      })
      return
    }
    const fresh = at - head.observedAtMs <= 2 * this.plan.fees.slotMs
    // A baseline waiting for its batching trigger consumes no transport quote.
    if (c.reason === 'WAIT' && this.preset !== 'blobbus_v1') {
      this.write('DECISION', {
        at,
        action: fresh ? 'WAIT' : 'BLOCKED',
        reason: fresh ? 'BATCH_TRIGGER' : 'STALE_QUOTE',
        trigger: c.reason,
        eventIds: c.records.map((h) => h.eventId),
        bytes: c.bytes,
        head: head.blockHash,
        minimumDeadline: selected.minimumDeadline,
      })
      return
    }
    let batch = this.cachedBatch
    if (
      !batch ||
      batch.messageCount !== c.records.length ||
      !batch.eventIds.every((id, i) => id === c.records[i]!.eventId)
    ) {
      const records = c.records.map((h) => this.queue.material.get(h.eventId)!)
      batch = registryBatch(records[0]!.context, records)
      this.cachedBatch = batch
    }
    if (batch.byteLength !== c.bytes) throw Error('SIM_COST_SIZE_MISMATCH')
    const gas = modeledGas(
      batch,
      this.blobExecutionGas,
      this.model.gasMarginBps,
    )
    const decision = decidePreset(selected, this.predict, {
      nowMs: at,
      guardMs: this.plan.resources.guardMs,
      quoteFresh: fresh,
      highWatermark: this.queue.used * 5 >= this.plan.resources.queueCap * 4,
      quote: this.sender.quote(head),
      funds: this.sender.funds,
      calldata: gas.CALLDATA,
      blob: gas.BLOB,
    })
    this.write('DECISION', {
      at,
      action: decision.action,
      reason: decision.reason,
      trigger: c.reason,
      batchHash: batch.hash,
      eventIds: batch.eventIds,
      bytes: c.bytes,
      head: head.blockHash,
      minimumDeadline: selected.minimumDeadline,
      costs: 'costs' in decision ? decision.costs : null,
      service: selected.fair?.service,
      budget: this.sender.funds,
    })
    if (decision.action === 'WAIT' && 'wakeAtMs' in decision)
      this.wake = decision.wakeAtMs
    if (decision.action !== 'PUBLISH') return
    const price = decision.costs.selected!
    if (!price.feasible) throw Error('INFEASIBLE_DECISION')
    this.rpc = this.sender.prepare({
      prepared: at,
      batchHash: batch.hash,
      transport: price.transport,
      eventIds: [...batch.eventIds],
      upper: price.upperWei,
      gas: gas[price.transport].gasEstimate,
      gasLimit: gas[price.transport].gasLimit,
      tip: BigInt(head.priorityFeeWei),
    })
    this.cachedBatch = null
    this.queue.reserve(c.records)
    if (selected.fair) this.fair = selected.fair.state
    this.wake = Infinity
    this.write('PREPARED', {
      at,
      nonce: this.rpc.nonce,
      batchHash: batch.hash,
      eventIds: batch.eventIds,
      transport: price.transport,
      gasEstimate: this.rpc.gas,
      gasLimit: this.rpc.gasLimit,
      tipWei: this.rpc.tip,
      upperWei: price.upperWei,
    })
  }
  finish() {
    this.advance(this.plan.censorAtMs)
    const horizon = this.plan.censorAtMs
    for (const e of this.queue.events.values())
      this.write('EVENT', {
        ...e,
        outboxCommitted: e.offered,
        firstSubmit: e.offered,
        verifiedAvailable: e.finalized,
        consumerApplied: e.finalized,
        rpcCensoredMs: e.rpc === null ? horizon - e.offered : null,
        applicationCensoredMs:
          e.finalized === null ? horizon - e.offered : null,
      })
    const metric = (group: 'warmup' | 'steady') => {
      const events = [...this.queue.events.values()].filter(
          (e) => e.cohort === group,
        ),
        accepted = events.filter((e) => e.accepted !== null)
      const due = accepted.filter((e) => e.deadline! <= horizon)
      const waits = accepted
        .filter((e) => e.rpc !== null)
        .map((e) => e.rpc! - e.accepted!)
        .sort((a, b) => a - b)
      const pending = accepted.filter((e) => e.finalized === null)
      const dispatched = accepted.filter((e) => e.rpc !== null)
      const included = dispatched.filter((e) => e.included !== null)
      const finalized = events.filter((e) => e.finalized !== null)
      return {
        offered: events.length,
        accepted: accepted.length,
        unaccepted: events.length - accepted.length,
        dispatched: dispatched.length,
        pendingDeadline: accepted.filter(
          (e) => e.rpc === null && e.deadline! > horizon,
        ).length,
        backlog: pending.length,
        backlogBytes: pending.reduce((n, e) => n + e.marginalBytes, 0),
        oldestBacklogAgeMs: pending.reduce<number | null>(
          (age, e) => Math.max(age ?? 0, horizon - e.accepted!),
          null,
        ),
        conditionalLatencyMs: {
          outboxToAdmission: quantiles(
            accepted.map((e) => e.accepted! - e.offered),
          ),
          outboxToRpc: quantiles(dispatched.map((e) => e.rpc! - e.offered)),
          acceptedToRpc: quantiles(waits),
          rpcToInclusion: quantiles(included.map((e) => e.included! - e.rpc!)),
          inclusionToFinality: quantiles(
            finalized.map((e) => e.finalized! - e.included!),
          ),
          outboxToApplication: quantiles(
            finalized.map((e) => e.finalized! - e.offered),
          ),
        },
        retries: events.reduce((n, e) => n + e.retries, 0),
        uniqueFinalized: finalized.length,
        uniqueFinalizedPayloadBytes: finalized.reduce(
          (total, e) => total + e.payloadBytes,
          0,
        ),
        finalizedEventIdsSha256: hashIds(finalized),
        applied: finalized.length,
        applicationCensored: events.length - finalized.length,
        dispatchCensored: accepted.length - waits.length,
        due: due.length,
        misses: due.filter((e) => e.rpc === null || e.rpc > e.deadline!).length,
        conditionalAcceptedToRpcP95Ms:
          waits[Math.ceil(waits.length * 0.95) - 1] ?? null,
      }
    }
    const outstanding = this.sender.outstanding()
    const completeness =
      outstanding.unmined || outstanding.provisional
        ? 'UNRESOLVED'
        : this.stopped ||
            [...this.queue.events.values()].some((e) => e.finalized === null)
          ? 'CENSORED'
          : 'COMPLETE'
    return {
      completeness,
      financialStatus: this.sender.reserved === 0n ? 'SETTLED' : 'UNRESOLVED',
      warmup: metric('warmup'),
      steady: metric('steady'),
      refusals: this.refusalCounts,
      finalizedWei: this.sender.finalized,
      provisionalWei: this.sender.provisional,
      upperReservedWei: this.sender.reserved,
      backlog: this.queue.used,
      ...outstanding,
    }
  }
}
function quantiles(values: number[]) {
  values.sort((a, b) => a - b)
  const pick = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null
  return {
    count: values.length,
    min: values[0] ?? null,
    p50: pick(0.5),
    p90: pick(0.9),
    p95: pick(0.95),
    p99: pick(0.99),
    p99Unstable: values.length < 10000,
    observationsAtOrAboveP99Rank: values.length
      ? values.length - Math.ceil(values.length * 0.99) + 1
      : 0,
    max: values.at(-1) ?? null,
  }
}
function hashIds(events: SimEvent[]) {
  return digest(
    events
      .map((e) => e.id)
      .sort()
      .join('\n') + '\n',
  )
}
