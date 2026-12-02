import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
} from '@blobbus/protocol'
import {
  checkInitial,
  checkSuccessor,
  compareHeads,
  minimumMarginal,
  type QueueHead,
} from '@blobbus/scheduler'
import {
  priceTransports,
  type FeeQuote,
  type Funds,
  type GasEstimate,
  type Transport,
} from '@blobbus/scheduler/cost'

export type Baseline =
  | 'calldata_immediate_v1'
  | 'calldata_batched_v1'
  | 'blob_full_timeout_v1'
  | 'bam_like_v1'
  | 'auto_current_v1'
// B0/B1 use calldata and B2/B3/B6 use blobs. The other policies price both.
export function requiredTransport(
  preset: import('./presets.js').Preset,
): Transport | undefined {
  switch (preset) {
    case 'calldata_immediate_v1':
    case 'calldata_batched_v1':
      return 'CALLDATA'
    case 'blob_full_timeout_v1':
    case 'bam_like_v1':
    case 'amfs_adapt_v1':
      return 'BLOB'
    default:
      return undefined
  }
}
export interface PackingOptions {
  nowMs: number
  timeoutMs?: number
  fillBasisPoints?: number
}
export interface Candidate {
  records: QueueHead[]
  bytes: number
  reason:
    | 'DEADLINE_GUARD'
    | 'COST_DECISION'
    | 'IMMEDIATE'
    | 'CAPACITY'
    | 'TIMEOUT'
    | 'READY_GROUP'
    | 'WAIT'
    | 'EMPTY'
  requiredTransport?: Transport
  deferred: number
}

const fifo = (left: QueueHead, right: QueueHead) =>
  compareHeads(left, right, -Infinity)
type Lane = { records: readonly QueueHead[]; index: number }

// The caller has already verified parent eligibility for the head of each
// lane. Validate successors as they become visible to the packer.
function head(lane: Lane, nowMs: number) {
  const h = lane.records[lane.index]
  if (h) {
    if (h.acceptedAtMs > nowMs) throw Error('FUTURE_ADMISSION')
    if (lane.index) checkSuccessor(lane.records[lane.index - 1]!, h)
  }
  return h
}

export interface LaneGroup {
  records: QueueHead[]
  bytes: number
}

export function laneGroup(
  prefix: readonly QueueHead[],
  nowMs: number,
  maxMarginal: number,
): LaneGroup {
  const lane = { records: prefix, index: 0 }
  const records: QueueHead[] = []
  let bytes = 0
  for (
    let h = head(lane, nowMs);
    h && records.length < MAX_RECORDS;
    h = head(lane, nowMs)
  ) {
    if (
      bytes + h.marginalBytes > MAX_BATCH_BYTES - BATCH_OVERHEAD_BYTES ||
      (records.length > 0 && bytes + h.marginalBytes > maxMarginal)
    )
      break
    bytes += h.marginalBytes
    records.push(h)
    lane.index++
  }
  return { records, bytes }
}

export function packGroups(ordered: readonly LaneGroup[]) {
  const records: QueueHead[] = []
  let bytes = BATCH_OVERHEAD_BYTES,
    deferred = 0
  for (const group of ordered) {
    if (
      bytes + group.bytes > MAX_BATCH_BYTES ||
      records.length + group.records.length > MAX_RECORDS
    ) {
      deferred++
      continue
    }
    bytes += group.bytes
    records.push(...group.records)
  }
  return { records, bytes: records.length ? bytes : 0, deferred }
}

function groups(initial: Lane[], options: Required<PackingOptions>): Candidate {
  const ready = initial
    .map((l) =>
      laneGroup(
        l.records,
        options.nowMs,
        MAX_BATCH_BYTES - BATCH_OVERHEAD_BYTES,
      ),
    )
    .filter(
      (group) =>
        (group.bytes + BATCH_OVERHEAD_BYTES) * 10000 >=
          MAX_BATCH_BYTES * options.fillBasisPoints ||
        options.nowMs - group.records[0]!.acceptedAtMs >= options.timeoutMs ||
        group.records.length >= 8,
    )
  ready.sort((a, b) => fifo(a.records[0]!, b.records[0]!))
  const packed = packGroups(ready)
  return {
    ...packed,
    requiredTransport: requiredTransport('bam_like_v1')!,
    reason: packed.records.length ? 'READY_GROUP' : 'WAIT',
  }
}

export function packBaseline(
  preset: Baseline,
  prefixes: readonly (readonly QueueHead[])[],
  input: PackingOptions,
): Candidate {
  const { nowMs, timeoutMs = 60000, fillBasisPoints = 7500 } = input
  const lanes = prefixes
    .filter((l) => l.length)
    .map((records) => ({ records, index: 0 }))
  const initial = lanes.map((l) => head(l, nowMs)!)
  // The production weighted selector's initial discovery window is bounded to
  // 256 heads. FIFO/whole-group baselines evaluate the whole declared in-memory
  // cohort, which can contain 400 W4 lanes. Keep every head/clock guard without
  // silently dropping contenders or weakening global lane uniqueness.
  if (new Set(initial.map(h => h.laneId)).size !== initial.length)
    throw Error('INVALID_QUEUE_SNAPSHOT')
  checkInitial([], nowMs, 0)
  for (let offset = 0; offset < initial.length; offset += 256)
    checkInitial(initial.slice(offset, offset + 256), nowMs, 0)
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 0 ||
    !Number.isSafeInteger(fillBasisPoints) ||
    fillBasisPoints < 1 ||
    fillBasisPoints > 10000
  )
    throw Error('INVALID_TRIGGER')
  if (!lanes.length)
    return { records: [], bytes: 0, reason: 'EMPTY', deferred: 0 }
  if (preset === 'bam_like_v1')
    return groups(lanes, { nowMs, timeoutMs, fillBasisPoints })
  const records: QueueHead[] = []
  let bytes = BATCH_OVERHEAD_BYTES,
    deferred = 0
  const single = preset === 'calldata_immediate_v1'
  while (lanes.length && records.length < MAX_RECORDS) {
    lanes.sort((a, b) => fifo(a.records[a.index]!, b.records[b.index]!))
    const lane = lanes[0]!,
      h = head(lane, nowMs)!
    if (bytes + h.marginalBytes > MAX_BATCH_BYTES) {
      deferred++
      lanes.shift()
      continue
    }
    bytes += h.marginalBytes
    records.push(h)
    if (single) break
    lane.index++
    if (!head(lane, nowMs)) lanes.shift()
  }
  const reason = single
    ? 'IMMEDIATE'
    : deferred ||
        records.length === MAX_RECORDS ||
        bytes + minimumMarginal > MAX_BATCH_BYTES
      ? 'CAPACITY'
      : nowMs - records[0]!.acceptedAtMs >= timeoutMs
        ? 'TIMEOUT'
        : 'WAIT'
  const required = requiredTransport(preset)
  return {
    records,
    bytes,
    deferred,
    reason,
    ...(required && { requiredTransport: required }),
  }
}

export function quoteBaseline(
  plan: Candidate,
  quote: FeeQuote,
  funds: Funds,
  calldata: GasEstimate | null,
  blob: GasEstimate | null,
) {
  if (plan.reason === 'WAIT' || plan.reason === 'EMPTY') return null
  return priceTransports(quote, funds, calldata, blob, plan.requiredTransport)
}
