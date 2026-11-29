import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
  type Bytes32,
} from '@blobbus/protocol'
import {
  selectWeighted,
  minimumMarginal,
  decideWait,
  type FairState,
  type WeightedPlan,
  type Predictor,
  type WaitInput,
  type QueueHead,
} from '@blobbus/scheduler'
import {
  packBaseline,
  quoteBaseline,
  type Candidate,
  type PackingOptions,
  type Baseline,
} from './baselines.js'
import { scorePrefixes, type ScoreState } from './amfs.js'

export type Preset =
  | Baseline
  | 'edf_drr_auto_v1'
  | 'amfs_adapt_v1'
  | 'blobbus_v1'
export interface PolicySnapshot extends PackingOptions {
  prefixes: readonly (readonly QueueHead[])[]
  fair: FairState
  score: ScoreState
  guardMs: number
  normalReservePercent: number
  b6PrefixBytes?: number
}
export interface Selection {
  preset: Preset
  candidate: Candidate
  minimumDeadline: number | null
  fair?: WeightedPlan
  scoring?: ReturnType<typeof scorePrefixes>
}

export function selectPreset(preset: Preset, s: PolicySnapshot): Selection {
  const lanes = s.prefixes.filter((l) => l.length)
  const minimumDeadline = lanes.length
    ? Math.min(...lanes.map((l) => l[0]!.effectiveDeadlineMs))
    : null
  if (preset === 'amfs_adapt_v1') {
    const scoring = scorePrefixes(lanes, s, s.score, s.b6PrefixBytes)
    return { preset, minimumDeadline, candidate: scoring.candidate, scoring }
  }
  if (preset !== 'edf_drr_auto_v1' && preset !== 'blobbus_v1')
    return {
      preset,
      minimumDeadline,
      candidate: packBaseline(preset, lanes, s),
    }
  const cursors = new Map(
    lanes.map((l) => [l[0]!.laneId, { prefix: l, index: 0 }]),
  )
  const heads = lanes.map((l) => l[0]!)
  const visible = new Map<Bytes32, QueueHead>()
  function observe(h: QueueHead) {
    if (h.acceptedAtMs > s.nowMs) throw Error('FUTURE_ADMISSION')
    visible.set(h.eventId, h)
  }
  for (const h of heads) observe(h)
  const pick = selectWeighted(heads, s.fair, {
    nowMs: s.nowMs,
    guardMs: s.guardMs,
    normalReservePercent: s.normalReservePercent,
  })
  let step = pick.next()
  while (!step.done) {
    const cursor = cursors.get(step.value.laneId)!
    const next = cursor.prefix[++cursor.index]
    if (next) observe(next)
    step = pick.next(next)
  }
  const fair = step.value
  const records = fair.service.map((v) => visible.get(v.eventId)!)
  const full =
    fair.capacityDeferred > 0 ||
    records.length === MAX_RECORDS ||
    fair.encodedBytes + minimumMarginal > MAX_BATCH_BYTES
  const oldest = Math.min(...heads.map((h) => h.acceptedAtMs))
  let reason: Candidate['reason'] = 'WAIT'
  if (!records.length) reason = 'EMPTY'
  else if (full) reason = 'CAPACITY'
  else if (minimumDeadline !== null && minimumDeadline <= s.nowMs + s.guardMs)
    reason = 'DEADLINE_GUARD'
  else if (s.nowMs - oldest >= (s.timeoutMs ?? 60000)) reason = 'TIMEOUT'
  else if (preset === 'blobbus_v1') reason = 'COST_DECISION'
  return {
    preset,
    minimumDeadline,
    fair,
    candidate: {
      records,
      bytes: fair.encodedBytes,
      deferred: fair.capacityDeferred,
      reason,
    },
  }
}

type QuoteInput = Pick<
  WaitInput,
  | 'funds'
  | 'quote'
  | 'calldata'
  | 'blob'
  | 'nowMs'
  | 'guardMs'
  | 'highWatermark'
  | 'quoteFresh'
>
// The caller quotes the selected exact batch before deciding. Fair service and
// tentative credit remain proposals until the common durable sender prepares it.
export function decidePreset(
  selection: Selection,
  predictor: Predictor,
  input: QuoteInput,
) {
  const c = selection.candidate
  if (!c.records.length && c.reason === 'WAIT')
    return { action: 'WAIT', reason: 'BATCH_TRIGGER' } as const
  if (!c.records.length) return { action: 'EMPTY', reason: 'EMPTY' } as const
  if (!input.quoteFresh)
    return { action: 'BLOCKED', reason: 'STALE_QUOTE' } as const
  if (selection.preset === 'blobbus_v1')
    return decideWait(predictor, {
      ...input,
      globalMinimumDeadlineMs: selection.minimumDeadline,
      marginalBytes: c.bytes - BATCH_OVERHEAD_BYTES,
      recordLimitReached: c.records.length === MAX_RECORDS || c.deferred > 0,
      flush: false,
    })
  if (c.reason === 'WAIT')
    return { action: 'WAIT', reason: 'BATCH_TRIGGER' } as const
  const costs = quoteBaseline(
    c,
    input.quote,
    input.funds,
    input.calldata,
    input.blob,
  )!
  if (!costs.selected)
    return {
      action: 'BLOCKED',
      reason: 'NO_FEASIBLE_TRANSPORT',
      costs,
    } as const
  return { action: 'PUBLISH', reason: c.reason, costs } as const
}
