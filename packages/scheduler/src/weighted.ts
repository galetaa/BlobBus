import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
  address,
  bytes32,
  uint64,
  type Address,
  type Bytes32,
} from '@blobbus/protocol'
import {
  checkInitial,
  checkSuccessor,
  compareHeads,
  minimumMarginal,
  type QueueHead,
} from './head.js'

export interface ProducerCredit {
  producer: Address
  weight: number
  deficit: number
  lastCreditedRound: bigint
  lastLane: Bytes32 | null
}

type StoredHead = Omit<QueueHead, 'sequence'> & { sequence: string | bigint }
export interface WeightedSnapshot {
  initial: readonly StoredHead[]
  successors: readonly StoredHead[]
  discovered?: readonly { afterEventId: Bytes32; head: StoredHead }[]
  base: Omit<FairState, 'round' | 'accounts'> & {
    round: string | bigint
    accounts: readonly (Omit<ProducerCredit, 'lastCreditedRound'> & {
      lastCreditedRound: string | bigint
    })[]
  }
  nowMs: number
  guardMs: number
  visitLimit: number
  producerContinuation?: Address
}

// The journal contains the exact points at which bounded discovery exposed new
// lanes. Replay needs no current queue, wall clock or database access.
export function replayWeighted(snapshot: WeightedSnapshot): WeightedPlan {
  const discovered = snapshot.discovered ?? []
  if (
    snapshot.initial.length > 256 || snapshot.successors.length > MAX_RECORDS ||
    discovered.length > MAX_RECORDS ||
    snapshot.initial.length + snapshot.successors.length + discovered.length > 1024
  ) throw new Error('INVALID_QUEUE_SNAPSHOT')
  const normalize = (h: StoredHead): QueueHead => ({
    ...h,
    producer: address(h.producer), laneId: bytes32(h.laneId),
    eventId: bytes32(h.eventId), previousEventId: bytes32(h.previousEventId),
    sequence: BigInt(uint64(String(h.sequence))),
  })
  const successors = new Map(snapshot.successors.map((h) =>
    [h.previousEventId, normalize(h)]))
  const heads = new Map(discovered.map((entry) =>
    [bytes32(entry.afterEventId), normalize(entry.head)]))
  if (successors.size !== snapshot.successors.length || heads.size !== discovered.length)
    throw new Error('INVALID_QUEUE_SNAPSHOT')
  const selection = selectWeighted(snapshot.initial.map(normalize), {
    round: BigInt(snapshot.base.round), cursor: snapshot.base.cursor,
    accounts: snapshot.base.accounts.map((a) => ({ ...a,
      lastCreditedRound: BigInt(a.lastCreditedRound) })),
  }, { nowMs: snapshot.nowMs, guardMs: snapshot.guardMs, visitLimit: snapshot.visitLimit,
    ...(snapshot.producerContinuation ? { producerContinuation: snapshot.producerContinuation } : {}) })
  let step = selection.next()
  while (!step.done) {
    const id = step.value.eventId, successor = successors.get(id), head = heads.get(id)
    successors.delete(id)
    heads.delete(id)
    step = selection.next({
      ...(successor ? { successor } : {}),
      ...(head ? { discovered: head } : {}),
    })
  }
  if (successors.size || heads.size) throw new Error('INVALID_QUEUE_SNAPSHOT')
  return step.value
}
export interface FairState {
  round: bigint
  cursor: Address | null
  accounts: readonly ProducerCredit[]
}
export interface FairOptions {
  nowMs: number
  guardMs?: number
  visitLimit?: number
  normalReservePercent?: number
  producerContinuation?: Address
}
export interface Service {
  eventId: Bytes32
  producer: Address
  bytes: number
  source: 'DRR' | 'EDF'
  selectionMode: 'EDF' | 'DRR_RESERVED' | 'DRR_REMAINDER'
}
export interface WeightedPlan {
  service: Service[]
  encodedBytes: number
  reserveTarget: number
  reserveUsed: number
  visits: number
  visitLimitReached: boolean
  producerPageExhausted?: boolean
  capacityDeferred: number
  headsExamined: number
  earned: { producer: Address; bytes: number }[]
  state: FairState
}
// A bounded store may reveal another lane of the same producer while advancing
// the selected prefix. Existing in-memory callers can still return just its
// successor. Discovery never grants another producer quantum.
export interface WeightedAdvance {
  successor?: QueueHead
  discovered?: QueueHead
}
const creditCap = 2 * MAX_BATCH_BYTES
export function* selectWeighted(
  initial: readonly QueueHead[],
  base: FairState,
  options: FairOptions,
): Generator<QueueHead, WeightedPlan, QueueHead | WeightedAdvance | undefined> {
  const {
    nowMs,
    guardMs = 2000,
    visitLimit = 4096,
    normalReservePercent = 20,
    producerContinuation,
  } = options
  checkInitial(initial, nowMs, guardMs)
  if (
    !Number.isInteger(visitLimit) ||
    visitLimit < 1 ||
    visitLimit > 4096 ||
    !Number.isInteger(normalReservePercent) ||
    normalReservePercent < 0 ||
    normalReservePercent > 100 ||
    base.round < 0n
  )
    throw new Error('INVALID_FAIR_STATE')
  const accounts = new Map<Address, ProducerCredit>()
  for (const a of base.accounts) {
    if (
      accounts.has(a.producer) ||
      !Number.isInteger(a.weight) ||
      a.weight < 1 ||
      a.weight > 100 ||
      !Number.isInteger(a.deficit) ||
      a.deficit < 0 ||
      a.deficit > creditCap ||
      a.lastCreditedRound > base.round ||
      a.lastCreditedRound < -1n
    )
      throw new Error('INVALID_FAIR_STATE')
    accounts.set(a.producer, { ...a })
  }
  for (const head of initial)
    if (!accounts.has(head.producer))
      accounts.set(head.producer, {
        producer: head.producer,
        weight: 1,
        deficit: 0,
        lastCreditedRound: -1n,
        lastLane: null,
      })
  const pending = new Map(initial.map((h) => [h.laneId, h]))
  const knownLanes = new Set(pending.keys())
  const urgent = (h: QueueHead) => h.effectiveDeadlineMs <= nowMs + guardMs
  const reserveTarget = initial.some((h) => !urgent(h))
    ? Math.floor(
        ((MAX_BATCH_BYTES - BATCH_OVERHEAD_BYTES) * normalReservePercent) / 100,
      )
    : 0
  let phase: 'reserve' | 'urgent' | 'normal' = reserveTarget
    ? 'reserve'
    : 'urgent'
  let bytes = BATCH_OVERHEAD_BYTES,
    reserveUsed = 0,
    visits = 0,
    headsExamined = initial.length
  let round = base.round,
    cursor = base.cursor,
    visitLimitReached = false,
    producerPageExhausted = false
  const earned = new Map<Address, number>(),
    service: Service[] = []
  // A visit spans multiple records until the producer's turn ends. In that
  // interval changing lanes must not generate another quantum.
  let visiting: Address | null = null
  while (
    service.length < MAX_RECORDS &&
    bytes + minimumMarginal <= MAX_BATCH_BYTES
  ) {
    const fitting = [...pending.values()].filter(
      (h) => bytes + h.marginalBytes <= MAX_BATCH_BYTES,
    )
    let selected: QueueHead | undefined
    if (phase === 'urgent') {
      selected = fitting
        .filter(urgent)
        .sort((a, b) => compareHeads(a, b, nowMs + guardMs))[0]
      if (!selected) {
        phase = 'normal'
        continue
      }
    } else {
      if (producerPageExhausted) break
      const normal = fitting.filter((h) => !urgent(h))
      if (
        !normal.length ||
        (phase === 'reserve' && reserveUsed >= reserveTarget)
      ) {
        if (phase === 'normal') break
        phase = 'urgent'
        continue
      }
      const producers = [...new Set([
        ...normal.map((h) => h.producer),
        ...(producerContinuation ? [producerContinuation] : []),
      ])].sort()
      let producer = cursor ? producers.find((p) => p >= cursor!) : producers[0]
      if (!producer) {
        round++
        producer = producers[0]!
      }
      if (producer === producerContinuation) {
        cursor = producer
        producerPageExhausted = true
        visiting = null
        if (phase === 'reserve') { phase = 'urgent'; continue }
        break
      }
      const account = accounts.get(producer)!
      if (visiting !== producer) {
        if (visits === visitLimit) {
          visitLimitReached = true
          if (phase === 'reserve') {
            phase = 'urgent'
            continue
          }
          break
        }
        visits++
        visiting = producer
      }
      cursor = producer
      if (account.lastCreditedRound !== round) {
        const grant = Math.min(
          1024 * account.weight,
          creditCap - account.deficit,
        )
        account.lastCreditedRound = round
        account.deficit += grant
        earned.set(producer, (earned.get(producer) ?? 0) + grant)
      }
      const lanes = normal
        .filter((h) => h.producer === producer)
        .sort((a, b) => (a.laneId < b.laneId ? -1 : 1))
      selected =
        lanes.find((h) => !account.lastLane || h.laneId > account.lastLane) ??
        lanes[0]!
      if (selected.marginalBytes > account.deficit) {
        const next = producers.find((p) => p > producer)
        if (!next) round++
        cursor = next ?? producers[0]!
        visiting = null
        continue
      }
      account.deficit -= selected.marginalBytes
      account.lastLane = selected.laneId
      if (phase === 'reserve') reserveUsed += selected.marginalBytes
    }
    service.push({
      eventId: selected.eventId,
      producer: selected.producer,
      bytes: selected.marginalBytes,
      source: phase === 'urgent' ? 'EDF' : 'DRR',
      selectionMode:
        phase === 'urgent'
          ? 'EDF'
          : phase === 'reserve'
            ? 'DRR_RESERVED'
            : 'DRR_REMAINDER',
    })
    pending.delete(selected.laneId)
    bytes += selected.marginalBytes
    if (
      service.length === MAX_RECORDS ||
      bytes + minimumMarginal > MAX_BATCH_BYTES
    )
      break
    const advance = yield selected
    const successor = advance && 'laneId' in advance
      ? advance
      : advance?.successor
    const discovered = advance && !('laneId' in advance)
      ? advance.discovered
      : undefined
    if (successor) {
      checkSuccessor(selected, successor)
      pending.set(successor.laneId, successor)
      headsExamined++
    }
    if (discovered) {
      checkInitial([discovered], nowMs, guardMs)
      if (
        discovered.producer !== selected.producer ||
        knownLanes.has(discovered.laneId)
      )
        throw new Error('INVALID_QUEUE_DISCOVERY')
      knownLanes.add(discovered.laneId)
      pending.set(discovered.laneId, discovered)
      headsExamined++
    }
    if (headsExamined > 1024) throw new Error('QUEUE_CANDIDATE_LIMIT')
  }
  return {
    service,
    encodedBytes: service.length ? bytes : 0,
    reserveTarget,
    reserveUsed,
    visits,
    visitLimitReached,
    ...(producerContinuation ? { producerPageExhausted } : {}),
    headsExamined,
    capacityDeferred: [...pending.values()].filter(
      (h) => bytes + h.marginalBytes > MAX_BATCH_BYTES,
    ).length,
    earned: [...earned]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([producer, bytes]) => ({ producer, bytes })),
    state: {
      round,
      cursor,
      accounts: [...accounts.values()].sort((a, b) =>
        a.producer < b.producer ? -1 : 1,
      ),
    },
  }
}
