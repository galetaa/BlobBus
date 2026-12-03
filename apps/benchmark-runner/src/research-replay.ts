import type { ApplicationManifest } from '@blobbus/config'
import { checkpointReplay, restoreReplay, type ReplayMaterial } from './replay-checkpoint.js'
import { registryBatch, type RegistryBatch } from '@blobbus/chain'
import { address, bytes32, decodeCanonicalBatch, type RecordResult } from '@blobbus/protocol'
import { coldPredictor, observeBin, observeHead, type FairState } from '@blobbus/scheduler'
import { initialScore } from './amfs.js'
import { digest } from './plan.js'
import { failureClock, failureTimeline, type FailureScenario } from './faults.js'
import { modeledGas, type Model, type Study, type Header, type SimEvent, type WriteRecord } from './core-model.js'
import type { Preset } from './presets.js'
import { researchModel, type ExperimentPolicy } from './experiments.js'
import { ResearchQueue } from './research-queue.js'
import { ResearchSender, type ResearchIntent } from './research-sender.js'
import { selectResearch, decideResearch, laneAccount } from './research-selection.js'

type Task = { at: number } & (
  | { stage: 'offer' | 'admit' | 'retry'; event: SimEvent }
  | { stage: 'invalid'; id: string; reason: string }
  | { stage: 'fetch' | 'verified'; tx: ResearchIntent; occurrence: string }
)
class Calendar {
  private readonly times: number[] = []
  private readonly rows = new Map<number, Task[]>()
  get first() { return this.times[0] ?? Infinity }
  add(task: Task) {
    const existing = this.rows.get(task.at)
    if (existing) { existing.push(task); return }
    this.rows.set(task.at, [task])
    let i = this.times.length
    this.times.push(task.at)
    while (i) {
      const p = (i - 1) >> 1
      if (this.times[p]! <= task.at) break
      this.times[i] = this.times[p]!; i = p
    }
    this.times[i] = task.at
  }
  pop(at: number) {
    if (this.first !== at) return []
    const rows = this.rows.get(at)!; this.rows.delete(at)
    const last = this.times.pop()!
    if (this.times.length) {
      let i = 0
      while (i * 2 + 1 < this.times.length) {
        let child = i * 2 + 1
        if (child + 1 < this.times.length && this.times[child + 1]! < this.times[child]!) child++
        if (this.times[child]! >= last) break
        this.times[i] = this.times[child]!; i = child
      }
      this.times[i] = last
    }
    return rows
  }
}
export class ResearchReplay {
  readonly queue: ResearchQueue
  readonly sender: ResearchSender
  private readonly calendar = new Calendar()
  private readonly clock: ReturnType<typeof failureClock>
  private readonly faults: ReturnType<typeof failureTimeline>
  private faultClockAt = -1
  private faultIndex = 0
  private tick = 0
  private head = 0
  private wake = Infinity
  private binBytes = 0n
  private predict = coldPredictor()
  private fair: FairState
  private score = initialScore()
  private cachedBatch: RegistryBatch | null = null
  private readonly batches = new Map<number, RegistryBatch>()
  private readonly firstInclusion = new Map<string, number>()
  private stopped = false
  private previousOffer = -1
  private requests = 0
  private duplicates = 0
  private readonly requestIds = new Map<string, { at: number; valid: boolean }>()
  private readonly refusals: Record<string, number> = {}
  private readonly faultsObserved: Record<string, number> = {}
  private readonly decisions: Record<string, number> = {}
  private readonly service = new Map<string, { bytes: number; drrBytes: number; edfBytes: number; records: number }>()
  constructor(
    private readonly plan: Study, private readonly model: Model,
    private readonly trace: Header[], private readonly preset: Preset,
    grants: readonly string[], weights: readonly number[],
    private readonly blobExecutionGas: bigint, private readonly write: WriteRecord,
    private readonly policy: ExperimentPolicy, failure: FailureScenario,
  ) {
    this.queue = new ResearchQueue(plan)
    this.clock = failureClock(failure); this.faults = failureTimeline(failure)
    this.fair = { round: 0n, cursor: null,
      accounts: [...new Set(grants)].map((p, i) => ({ producer: address(p),
        weight: weights[i % weights.length]!, deficit: 0, lastCreditedRound: -1n, lastLane: null })) }
    this.sender = new ResearchSender(plan, model, (kind, item) => {
      if (['RPC_UNAVAILABLE', 'RPC_UNKNOWN', 'RPC_RECONCILED', 'ORPHANED', 'CHAIN_OBSERVATION_UNAVAILABLE'].includes(kind))
        this.faultsObserved[kind] = (this.faultsObserved[kind] ?? 0) + 1
      this.write(kind, item)
    }, {
      accepted: (tx, at) => { for (const id of tx.eventIds) this.queue.events.get(id)!.rpc ??= at },
      included: (tx, at) => {
        for (const id of tx.eventIds) {
          this.queue.events.get(id)!.included = tx.includedAt
          if (!this.firstInclusion.has(id)) this.firstInclusion.set(id, tx.includedAt!)
        }
        if (tx.outcome === 'SUCCESS' && !tx.eventIds.every((id) => this.queue.available.has(id)))
          this.calendar.add({ at: at + researchModel.archiveFetchMs, stage: 'fetch', tx, occurrence: tx.includedHash! })
      },
      orphaned: (tx) => { for (const id of tx.eventIds) this.queue.events.get(id)!.included = null },
      finalized: (tx, at) => {
        if (tx.outcome === 'SUCCESS') {
          for (const id of tx.eventIds) this.queue.settle(this.queue.events.get(id)!, at)
          const verified = this.policy.archiveVerification === 'on'
          const ids = this.queue.applyAvailable(at, verified)
          this.write(verified ? 'APPLIED' : 'DIAGNOSTIC_DELIVERED', { at, eventIds: ids, ...(verified ? {} : { verified: false }) })
        }
      },
    })
  }
  checkpoint(material?: ReplayMaterial): Buffer {
    return checkpointReplay('research', this, this.calendar, material)
  }
  async restore(snapshot: Uint8Array, application: ApplicationManifest, material?: ReplayMaterial) {
    if (this.tick !== 0 || this.previousOffer !== -1) throw Error('REPLAY_RESTORE_REQUIRES_FRESH_ENGINE')
    await restoreReplay('research', this, this.calendar, snapshot, application, material)
    if (this.faultClockAt >= 0) this.clock(this.faultClockAt)
  }
  request(checked: RecordResult, at: number, requestedId?: string) {
    if (this.stopped || at < this.previousOffer || at >= this.plan.timeline.warmup + this.plan.timeline.steady)
      throw Error('INVALID_RESEARCH_OFFER_TIME')
    this.advance(at - 1); this.previousOffer = at; this.requests++
    const id = requestedId ?? (checked.valid ? checked.event.eventId : checked.eventId)
    if (!this.requestIds.has(id)) this.requestIds.set(id, { at, valid: checked.valid })
    else if (checked.valid) this.requestIds.get(id)!.valid = true
    this.write('REQUEST', { at, request: this.requests, eventId: id, valid: checked.valid })
    if (!checked.valid) {
      if (checked.authenticAuthorized) throw Error('UNMODELED_AUTHENTIC_SCHEMA_REJECTION')
      this.calendar.add({ at: at + this.model.admissionCommitDelayMs, stage: 'invalid', id, reason: checked.reason })
      return
    }
    const duplicate = this.queue.events.has(checked.event.eventId)
    const event = this.queue.offer(checked.event, this.requestIds.get(id)!.at)
    if (this.policy.selection === 'per-lane-negative-control' && this.preset === 'blobbus_v1') {
      const account = laneAccount(event.lane)
      if (!this.fair.accounts.some((a) => a.producer === account)) {
        const producer = this.fair.accounts.find((a) => a.producer === event.producer)
        this.fair = { ...this.fair, accounts: [...this.fair.accounts, {
          producer: account, weight: producer?.weight ?? 1, deficit: 0, lastCreditedRound: -1n, lastLane: null,
        }] }
      }
    }
    if (duplicate) this.write('DUPLICATE_REQUEST', { at, eventId: event.id })
    this.calendar.add({ at, stage: 'offer', event })
  }
  stop(at: number) { this.advance(at - 1); this.stopped = true; this.write('STOPPING', { at }) }
  progress() {
    return { requests: this.requests, uniqueOffered: this.requestIds.size,
      accepted: [...this.queue.events.values()].filter((e) => e.accepted !== null).length,
      applied: this.queue.applied.size, diagnosticApplied: this.queue.diagnosticApplied.size,
      refusalAttempts: Object.values(this.refusals).reduce((a, b) => a + b, 0),
      ...this.sender.outstanding() }
  }
  advance(end: number) {
    while (true) {
      const at = Math.min(this.tick, this.trace[this.head]?.observedAtMs ?? Infinity,
        this.calendar.first, this.sender.nextRpcAt, this.wake,
        this.faults[this.faultIndex]?.observedAtMs ?? Infinity)
      if (at > end) break
      const faults = this.clock(at)
      this.faultClockAt = at
      while (this.faults[this.faultIndex]?.observedAtMs === at)
        this.write('FAULT', this.faults[this.faultIndex++]!)
      for (const depth of faults.reorgDepths) {
        this.sender.reorg(at, depth); this.predict = coldPredictor()
      }
      const isTick = at === this.tick
      if (isTick) {
        this.tick += this.model.schedulerTickMs
        if (at) {
          this.predict = observeBin(this.predict, BigInt(at / 1000 - 1), this.binBytes, this.policy.ewmaAlphaTenths)
          this.binBytes = 0n
        }
      }
      const header = this.trace[this.head]
      if (header?.observedAtMs === at) {
        this.head++
        const observed = this.sender.header(header, at, faults)
        if (observed) {
          const quote = this.sender.quote(observed)
          this.predict = observeHead(this.predict, { number: BigInt(observed.number), hash: bytes32(observed.blockHash) },
            quote.executionPrice, quote.blobBaseFee, true, this.policy.ewmaAlphaTenths)
        }
      }
      this.sender.rpc(at, faults)
      let accepted = false
      for (const task of this.calendar.pop(at)) {
        if (task.stage === 'invalid') {
          if (this.stopped) continue
          this.refusals[task.reason] = (this.refusals[task.reason] ?? 0) + 1
          this.write('REFUSAL', { at, eventId: task.id, reason: task.reason, retry: false, authenticated: false })
        } else if (task.stage === 'offer') {
          if (!this.stopped) this.calendar.add({ ...task, at: at + this.model.admissionCommitDelayMs, stage: 'admit' })
        } else if (task.stage === 'admit' || task.stage === 'retry') {
          if (this.stopped) continue
          const e = task.event
          if (task.stage === 'retry') e.retries++
          const reason = this.queue.admitResearch(e, at)
          if (reason === 'DUPLICATE') {
            this.duplicates++; this.write('DUPLICATE', { at, eventId: e.id, acceptedAt: e.accepted, deadline: e.deadline })
          } else if (reason) {
            e.lastRefusal = reason; this.refusals[reason] = (this.refusals[reason] ?? 0) + 1
            const retry = reason !== 'SEQUENCE_CONFLICT' && e.retries < this.model.maxRetriesPerEvent
            this.write('REFUSAL', { at, eventId: e.id, lane: e.lane, sequence: e.sequence, reason, retry, authenticated: true })
            if (retry) this.calendar.add({ at: at + Math.min(this.model.retryCapMs, this.model.retryBaseMs * 2 ** e.retries) + this.model.admissionCommitDelayMs, event: e, stage: 'retry' })
          } else {
            accepted = true; this.binBytes += BigInt(e.marginalBytes)
            this.write('ACCEPTED', { at, eventId: e.id, lane: e.lane, sequence: e.sequence, parent: e.parent,
              producer: e.producer, deadline: e.deadline, retries: e.retries, marginalBytes: e.marginalBytes })
          }
        } else if (task.stage === 'fetch') {
          const tx = task.tx
          if (tx.includedHash !== task.occurrence) continue
          const available = tx.transport === 'BLOB' ? faults.archiveAvailable : faults.rpcAvailable
          if (!available) {
            const kind = tx.transport === 'BLOB' ? 'ARCHIVE_UNAVAILABLE' : 'CALLDATA_UNAVAILABLE'
            this.faultsObserved[kind] = (this.faultsObserved[kind] ?? 0) + 1
            this.write(kind, { at, nonce: tx.nonce })
            this.calendar.add({ ...task, at: at + researchModel.archiveRetryMs })
          } else {
            const batch = this.batches.get(tx.nonce)!
            this.write('READER_FETCHED', { at, nonce: tx.nonce, transport: tx.transport, byteLength: batch.byteLength })
            if (this.policy.archiveVerification === 'off-diagnostic-only') {
              const ids = this.queue.makeAvailable(tx.eventIds, at, false)
              this.write('DIAGNOSTIC_DELIVERED', { at, nonce: tx.nonce, eventIds: ids, verified: false })
            } else {
              // Actual canonical decoder is exercised; the duration remains a model.
              decodeCanonicalBatch(Buffer.from(batch.bytes.slice(2), 'hex'), batch)
              const duration = batch.messageCount * researchModel.verificationMsPerRecord
                + Math.ceil(batch.byteLength / 4096) * researchModel.verificationMsPer4096Bytes
              this.calendar.add({ at: at + duration, stage: 'verified', tx, occurrence: task.occurrence })
            }
          }
        } else if (task.stage === 'verified') {
          if (task.tx.includedHash !== task.occurrence) continue
          const ids = this.queue.makeAvailable(task.tx.eventIds, at, true)
          this.write('VERIFIED_AVAILABLE', { at, nonce: task.tx.nonce, eventIds: task.tx.eventIds })
          this.write('APPLIED', { at, eventIds: ids })
        }
      }
      const woken = at === this.wake
      if (woken) this.wake = Infinity
      if (!this.stopped && (isTick || header?.observedAtMs === at || accepted || woken)) this.decide(at)
    }
  }
  private decide(at: number) {
    const head = this.sender.observed
    if (this.sender.busy || !head || !this.queue.used) return
    const prefixes = this.queue.prefixes()
    if (!prefixes.length) return
    const selected = selectResearch(this.preset, { prefixes, nowMs: at, fair: this.fair,
      score: this.score, guardMs: this.policy.guardMs, normalReservePercent: this.policy.normalReservePercent }, this.policy)
    if (selected.scoring) this.score = selected.scoring.state
    const c = selected.candidate
    if (!c.records.length) {
      if (selected.fair) this.fair = selected.fair.state
      this.write('DECISION', { at, action: c.reason === 'WAIT' ? 'WAIT' : 'EMPTY', reason: c.reason }); return
    }
    const fresh = at - head.observedAtMs <= 2 * this.plan.fees.slotMs
    if (c.reason === 'WAIT' && this.preset !== 'blobbus_v1') {
      this.decisions.BATCH_TRIGGER = (this.decisions.BATCH_TRIGGER ?? 0) + 1
      this.write('DECISION', { at, action: fresh ? 'WAIT' : 'BLOCKED', reason: fresh ? 'BATCH_TRIGGER' : 'STALE_QUOTE', eventIds: c.records.map((h) => h.eventId) }); return
    }
    let batch = this.cachedBatch
    if (!batch || batch.messageCount !== c.records.length || !batch.eventIds.every((id, i) => id === c.records[i]!.eventId)) {
      const records = c.records.map((h) => this.queue.material.get(h.eventId)!)
      batch = registryBatch(records[0]!.context, records); this.cachedBatch = batch
    }
    if (batch.byteLength !== c.bytes) throw Error('RESEARCH_COST_SIZE_MISMATCH')
    const gas = modeledGas(batch, this.blobExecutionGas, this.model.gasMarginBps)
    const decision = decideResearch(selected, this.predict, { nowMs: at, guardMs: this.policy.guardMs,
      quoteFresh: fresh, highWatermark: this.queue.used * 5 >= this.plan.resources.queueCap * 4,
      quote: this.sender.quote(head), funds: this.sender.funds, calldata: gas.CALLDATA, blob: gas.BLOB }, this.policy)
    this.decisions[decision.reason] = (this.decisions[decision.reason] ?? 0) + 1
    this.write('DECISION', { at, action: decision.action, reason: decision.reason, trigger: c.reason,
      batchHash: batch.hash, eventIds: batch.eventIds, bytes: c.bytes, head: head.blockHash,
      minimumDeadline: selected.minimumDeadline, costs: 'costs' in decision ? decision.costs : null,
      predictor: this.predict, service: selected.fair?.service, creditDomain: this.policy.selection === 'per-lane-negative-control' ? 'lane' : 'producer',
      score: selected.scoring, budget: this.sender.funds })
    if (decision.action === 'WAIT' && 'wakeAtMs' in decision) this.wake = decision.wakeAtMs
    if (decision.action !== 'PUBLISH') return
    const price = decision.costs.selected!
    const tx = this.sender.prepare({ prepared: at, batchHash: batch.hash, transport: price.transport,
      eventIds: [...batch.eventIds], upper: price.upperWei, gas: gas[price.transport].gasEstimate,
      gasLimit: gas[price.transport].gasLimit, tip: BigInt(head.priorityFeeWei) })
    this.batches.set(tx.nonce, batch); this.cachedBatch = null
    this.queue.reserve(c.records)
    if (selected.fair) {
      this.fair = selected.fair.state
      for (const s of selected.fair.service) {
        const totals = this.service.get(s.producer) ?? { bytes: 0, drrBytes: 0, edfBytes: 0, records: 0 }
        totals.bytes += s.bytes; totals.records++
        if (s.source === 'DRR') totals.drrBytes += s.bytes; else totals.edfBytes += s.bytes
        this.service.set(s.producer, totals)
      }
    }
    this.wake = Infinity
  }
  finish() {
    this.advance(this.plan.censorAtMs)
    const horizon = this.plan.censorAtMs
    const all = [...this.queue.events.values()]
    for (const e of all) this.write('EVENT', { ...e, firstInclusion: this.firstInclusion.get(e.id) ?? null, verifiedAvailable: this.queue.available.get(e.id) ?? null,
      consumerApplied: this.queue.applied.get(e.id) ?? null, diagnosticApplied: this.queue.diagnosticApplied.get(e.id) ?? null,
      laneBlocked: this.queue.blocked.has(e.lane), rpcCensoredMs: e.rpc === null ? horizon - e.offered : null,
      applicationCensoredMs: this.queue.applied.has(e.id) ? null : horizon - e.offered })
    const metric = (group: 'warmup' | 'steady') => {
      const requests = [...this.requestIds].filter(([, e]) => (e.at < this.plan.timeline.warmup ? 'warmup' : 'steady') === group)
      const events = all.filter((e) => e.cohort === group), accepted = events.filter((e) => e.accepted !== null)
      const finalized = events.filter((e) => e.finalized !== null)
      const verified = finalized.filter((e) => this.queue.available.has(e.id))
      const applied = events.filter((e) => this.queue.applied.has(e.id))
      const dispatched = accepted.filter((e) => e.rpc !== null)
      const waits = dispatched.map((e) => e.rpc! - e.accepted!).sort((a, b) => a - b)
      const due = accepted.filter((e) => e.deadline! <= horizon)
      return {
        offered: requests.length, validOffered: events.length, invalidOffered: requests.filter(([, e]) => !e.valid).length,
        accepted: accepted.length, unaccepted: requests.length - accepted.length,
        dispatched: dispatched.length, canonicalFinalized: finalized.length,
        uniqueFinalized: verified.length, uniqueFinalizedPayloadBytes: verified.reduce((n, e) => n + e.payloadBytes, 0),
        finalizedEventIdsSha256: digest(verified.map((e) => e.id).sort().join('\n') + '\n'),
        applied: applied.length,
        diagnosticApplied: events.filter((e) => this.queue.diagnosticApplied.has(e.id)).length,
        applicationCensored: requests.length - applied.length,
        dispatchCensored: accepted.length - dispatched.length,
        rpcTimeUnknownConfirmed: accepted.filter((e) => e.rpc === null && e.included !== null).length,
        due: due.length, misses: due.filter((e) => e.rpc === null || e.rpc > e.deadline!).length,
        missesIsUpperBound: true,
        deadlineUnknown: due.filter((e) => e.rpc === null && e.included !== null).length,
        retries: events.reduce((n, e) => n + e.retries, 0),
        backlog: accepted.filter((e) => e.finalized === null).length,
        blocked: events.filter((e) => this.queue.blocked.has(e.lane) && !this.queue.applied.has(e.id)).length,
        conditionalAcceptedToRpcP95Ms: waits[Math.ceil(waits.length * 0.95) - 1] ?? null,
        conditionalOutboxToApplicationP95Ms: quantile(applied.map((e) => this.queue.applied.get(e.id)! - e.offered)),
        conditionalFirstInclusionToVerificationP95Ms: quantile(verified.map((e) => this.queue.available.get(e.id)! - this.firstInclusion.get(e.id)!)),
        conditionalFinalityToApplicationP95Ms: quantile(applied.map((e) => this.queue.applied.get(e.id)! - e.finalized!)),
      }
    }
    const outstanding = this.sender.outstanding()
    const final = this.sender.intents.filter((t) => t.finalized !== null)
    const paidRevert = final.filter((t) => t.outcome === 'REVERT').reduce((n, t) => n + t.actual!, 0n)
    const seen = new Set<string>()
    let paidDuplicate = 0n
    for (const tx of final) {
      if (tx.outcome === 'REVERT') continue
      if (tx.eventIds.every((id) => seen.has(id))) paidDuplicate += tx.actual!
      for (const id of tx.eventIds) seen.add(id)
    }
    return {
      completeness: outstanding.unmined || outstanding.provisional ? 'UNRESOLVED'
        : this.stopped || this.queue.applied.size !== this.requestIds.size ? 'CENSORED' : 'COMPLETE',
      financialStatus: this.sender.reserved ? 'UNRESOLVED' : 'SETTLED',
      requests: this.requests, uniqueOffered: this.requestIds.size, duplicateResponses: this.duplicates,
      warmup: metric('warmup'), steady: metric('steady'), refusals: this.refusals,
      faultsObserved: this.faultsObserved, decisions: this.decisions,
      finalizedWei: this.sender.finalized, provisionalWei: this.sender.provisional,
      upperReservedWei: this.sender.reserved, paidTransactions: final.length,
      paidSubtotalsWei: { data: this.sender.finalized - paidRevert - paidDuplicate, revert: paidRevert, duplicate: paidDuplicate },
      transportWei: Object.fromEntries(['BLOB', 'CALLDATA'].map((transport) => [transport,
        final.filter((t) => t.transport === transport).reduce((n, t) => n + t.actual!, 0n)])),
      backlog: this.queue.used, blockedLanes: this.queue.blocked.size,
      serviceByProducer: [...this.service].sort(([a], [b]) => a.localeCompare(b)).map(([producer, totals]) => ({ producer, ...totals })),
      readerGuarantee: this.policy.archiveVerification === 'on' ? 'MODELED_VERIFIED_READER' : 'DIAGNOSTIC_UNVERIFIED_READER',
      ...outstanding,
    }
  }
}
function quantile(values: number[]) { return values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? null }
