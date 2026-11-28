import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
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
  capacityDeferred: number
  headsExamined: number
  earned: { producer: Address; bytes: number }[]
  state: FairState
}
const creditCap = 2 * MAX_BATCH_BYTES
export function* selectWeighted(
  initial: readonly QueueHead[],
  base: FairState,
  options: FairOptions,
): Generator<QueueHead, WeightedPlan, QueueHead | undefined> {
  const {
    nowMs,
    guardMs = 2000,
    visitLimit = 4096,
    normalReservePercent = 20,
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
    visitLimitReached = false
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
      const normal = fitting.filter((h) => !urgent(h))
      if (
        !normal.length ||
        (phase === 'reserve' && reserveUsed >= reserveTarget)
      ) {
        if (phase === 'normal') break
        phase = 'urgent'
        continue
      }
      const producers = [...new Set(normal.map((h) => h.producer))].sort()
      let producer = cursor ? producers.find((p) => p >= cursor!) : producers[0]
      if (!producer) {
        round++
        producer = producers[0]!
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
    const successor = yield selected
    if (successor) {
      checkSuccessor(selected, successor)
      pending.set(successor.laneId, successor)
      headsExamined++
    }
  }
  return {
    service,
    encodedBytes: service.length ? bytes : 0,
    reserveTarget,
    reserveUsed,
    visits,
    visitLimitReached,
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
