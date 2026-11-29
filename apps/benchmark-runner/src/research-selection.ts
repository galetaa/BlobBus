import { address, BATCH_OVERHEAD_BYTES, MAX_BATCH_BYTES, MAX_RECORDS } from '@blobbus/protocol'
import { selectFifo, decideWait, type Predictor, type WaitInput } from '@blobbus/scheduler'
import { priceTransports } from '@blobbus/scheduler/cost'
import { selectPreset, decidePreset, type Selection, type Preset, type PolicySnapshot } from './presets.js'
import type { ExperimentPolicy } from './experiments.js'

export const laneAccount = (lane: string) => address('0x' + lane.slice(-40))

export function selectResearch(preset: Preset, snapshot: PolicySnapshot, policy: ExperimentPolicy): Selection {
  const s = { ...snapshot, guardMs: policy.guardMs,
    normalReservePercent: policy.normalReservePercent, b6PrefixBytes: policy.b6PrefixBytes }
  if (preset !== 'blobbus_v1' || policy.selection === 'EDF-DRR') return selectPreset(preset, s)
  const original = new Map(s.prefixes.flat().map((h) => [h.eventId, h]))
  if (policy.selection !== 'EDF-only') {
    const prefixes = s.prefixes.map((p) => p.map((h) => ({
      ...h,
      ...(policy.selection === 'DRR-only' && { effectiveDeadlineMs: Number.MAX_SAFE_INTEGER }),
      ...(policy.selection === 'per-lane-negative-control' && { producer: laneAccount(h.laneId) }),
    })))
    const selected = selectPreset(preset, { ...s, prefixes })
    // Selection is proposed in the experimental credit domain, but serialization
    // always uses the original signed producer/lane/sequence and real deadlines.
    selected.candidate.records = selected.candidate.records.map((h) => original.get(h.eventId)!)
    selected.minimumDeadline = s.prefixes.length ? Math.min(...s.prefixes.map((p) => p[0]!.effectiveDeadlineMs)) : null
    if (selected.fair) selected.fair.service = selected.fair.service.map((v) => ({ ...v, producer: original.get(v.eventId)!.producer }))
    return selected
  }
  const cursors = new Map(s.prefixes.map((p) => [p[0]!.laneId, { p, at: 0 }]))
  const iterator = selectFifo(s.prefixes.map((p) => p[0]!), s.nowMs, Number.MAX_SAFE_INTEGER - s.nowMs)
  let step = iterator.next()
  while (!step.done) {
    const cursor = cursors.get(step.value.laneId)!
    step = iterator.next(cursor.p[++cursor.at])
  }
  const records = step.value.eventIds.map((id) => original.get(id)!)
  const minimumDeadline = s.prefixes.length ? Math.min(...s.prefixes.map((p) => p[0]!.effectiveDeadlineMs)) : null
  return {
    preset, minimumDeadline,
    candidate: {
      records, bytes: step.value.encodedBytes, deferred: step.value.capacityDeferred,
      reason: !records.length ? 'EMPTY' : step.value.capacityDeferred || records.length === MAX_RECORDS || step.value.encodedBytes + 544 > MAX_BATCH_BYTES
        ? 'CAPACITY' : minimumDeadline !== null && minimumDeadline <= s.nowMs + s.guardMs ? 'DEADLINE_GUARD' : 'COST_DECISION',
    },
    fair: {
      service: records.map((h) => ({ eventId: h.eventId, producer: h.producer, bytes: h.marginalBytes, source: 'EDF', selectionMode: 'EDF' })),
      state: s.fair, encodedBytes: step.value.encodedBytes,
      headsExamined: step.value.headsExamined, capacityDeferred: step.value.capacityDeferred,
      visits: 0, visitLimitReached: false, reserveTarget: 0, reserveUsed: 0, earned: [],
    },
  }
}
export function decideResearch(selection: Selection, predictor: Predictor, input: Omit<WaitInput, 'marginalBytes' | 'recordLimitReached' | 'globalMinimumDeadlineMs' | 'flush'>, policy: ExperimentPolicy) {
  if (selection.preset !== 'blobbus_v1') return decidePreset(selection, predictor, input)
  const c = selection.candidate
  const requiredTransport = policy.transport === 'AUTO' ? undefined : policy.transport
  if (!c.records.length) return { action: 'EMPTY', reason: 'EMPTY' } as const
  if (!input.quoteFresh) return { action: 'BLOCKED', reason: 'STALE_QUOTE' } as const
  if (!policy.costWait) {
    const costs = priceTransports(input.quote, input.funds, input.calldata, input.blob, requiredTransport)
    return costs.selected ? { action: 'PUBLISH', reason: 'COST_WAIT_DISABLED', costs } as const
      : { action: 'BLOCKED', reason: 'BOTH_TRANSPORTS_INFEASIBLE', costs } as const
  }
  return decideWait(predictor, {
    ...input, requiredTransport, guardMs: policy.guardMs,
    globalMinimumDeadlineMs: selection.minimumDeadline,
    marginalBytes: c.bytes - BATCH_OVERHEAD_BYTES,
    recordLimitReached: c.records.length === MAX_RECORDS || c.deferred > 0,
    flush: false,
  })
}
