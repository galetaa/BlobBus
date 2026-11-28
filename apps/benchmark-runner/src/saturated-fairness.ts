import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  address,
  bytes32,
  encodedBatchSize,
  encodeBatch,
  BATCH_OVERHEAD_BYTES,
  type Address,
  type Bytes32,
  type VerifiedRecord,
} from '@blobbus/protocol'
import type { FairState, QueueHead } from '@blobbus/scheduler'
import { initialScore } from './amfs.js'
import { cohort } from './cohort.js'
import { study, digest } from './plan.js'
import { selectPreset, type Preset } from './presets.js'

const planSchema = z.strictObject({
  id: z.literal('saturated-normal-service-v1'),
  source: z.literal('SYNTHETIC_PRELOADED'),
  seed: z.number().int(),
  content: z.literal('pseudorandom'),
  producers: z.literal(20),
  perProducer: z.number().int().positive(),
  payloadBytesCycle: z.array(z.number().int().min(0).max(8192)).nonempty(),
  decisionStartMs: z.number().int().nonnegative(),
  decisionIntervalMs: z.number().int().positive(),
  decisions: z.number().int().positive(),
  acceptedAtMs: z.literal('sequence - 1 for each lane'),
  deadlineFromAcceptanceMs: z.number().int().positive(),
  guardMs: z.number().int().nonnegative(),
  normalReservePercent: z.number().int().min(0).max(100),
  weightCycles: z
    .array(
      z.array(z.union([z.literal(1), z.literal(2), z.literal(4)])).nonempty(),
    )
    .nonempty(),
  starvationDefinition: z.string(),
  waitDefinition: z.string(),
  scope: z.string(),
})
type Plan = z.infer<typeof planSchema>

function gcd(a: bigint, b: bigint) {
  while (b) [a, b] = [b, a % b]
  return a
}
export function weightedJain(
  service: readonly { bytes: number; weight: number }[],
) {
  let scale = 1n
  for (const row of service) {
    if (
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0 ||
      !Number.isInteger(row.weight) ||
      row.weight < 1 ||
      row.weight > 100
    )
      throw Error('INVALID_FAIRNESS_OBSERVATION')
    const weight = BigInt(row.weight)
    scale = (scale / gcd(scale, weight)) * weight
  }
  const normalized = service.map(
    (row) => (BigInt(row.bytes) * scale) / BigInt(row.weight),
  )
  const sum = normalized.reduce((n, b) => n + b, 0n)
  if (!sum) return null
  const top = sum * sum,
    bottom = BigInt(service.length) * normalized.reduce((n, b) => n + b * b, 0n)
  const common = gcd(top, bottom)
  return {
    numerator: String(top / common),
    denominator: String(bottom / common),
  }
}

function replay(
  plan: Plan,
  preset: Preset,
  weights: number[],
  lanes: Map<Address, QueueHead[]>,
  verified: Map<Bytes32, VerifiedRecord>,
) {
  const producers = [...lanes.keys()]
  const stats = producers.map((producer, index) => ({
    producer,
    weight: weights[index % weights.length]!,
    offset: 0,
    servedBytes: 0,
    reservedBytes: 0,
    waits: [] as number[],
    opportunitiesWithoutService: 0,
    lastService: plan.decisionStartMs,
    longestGapMs: 0,
  }))
  const byProducer = new Map(stats.map((s) => [s.producer, s]))
  const pos = new Map(producers.map((p, i) => [p, i]))
  let fair: FairState = {
    round: 0n,
    cursor: null,
    accounts: stats.map((s) => ({
      producer: s.producer,
      weight: s.weight,
      deficit: 0,
      lastCreditedRound: -1n,
      lastLane: null,
    })),
  }
  let score = initialScore()
  const rounds: {
    nowMs: number
    trigger: string
    selected: number
    encodedBytes: number
    batchSha256: string | null
    service: number[]
    drrReservedBytes: number
    drrRemainderBytes: number
    selections: {
      eventId: Bytes32
      producerIndex: number
      marginalBytes: number
      mode: string
    }[]
  }[] = []
  for (let tick = 0; tick < plan.decisions; tick++) {
    const nowMs = plan.decisionStartMs + tick * plan.decisionIntervalMs
    const prefixes = stats.map((s) => lanes.get(s.producer)!.slice(s.offset))
    if (
      prefixes.some(
        (l) =>
          !l.length ||
          l[0]!.effectiveDeadlineMs <= nowMs + plan.guardMs ||
          l.at(-1)!.acceptedAtMs > nowMs,
      )
    )
      throw Error('SATURATED_NORMAL_ELIGIBILITY_LOST')
    const selected = selectPreset(preset, {
      prefixes,
      nowMs,
      fair,
      score,
      guardMs: plan.guardMs,
      normalReservePercent: plan.normalReservePercent,
    })
    const c = selected.candidate
    const records = ['WAIT', 'EMPTY'].includes(c.reason) ? [] : c.records
    if (selected.scoring) score = selected.scoring.state
    if (selected.fair && (records.length || !c.records.length))
      fair = selected.fair.state
    const service = Array<number>(producers.length).fill(0)
    const selections: {
      eventId: Bytes32
      producerIndex: number
      marginalBytes: number
      mode: string
    }[] = []
    const raw = records.map((h) => verified.get(h.eventId)!)
    const encoded = raw.length ? encodeBatch(raw[0]!.context, raw) : null
    let drrReservedBytes = 0,
      drrRemainderBytes = 0
    if (records.length && selected.fair) {
      if (selected.fair.service.some((s) => s.source !== 'DRR'))
        throw Error('STANDARD_ENTERED_EDF')
      drrReservedBytes = selected.fair.reserveUsed
      drrRemainderBytes =
        selected.fair.service.reduce((n, s) => n + s.bytes, 0) -
        drrReservedBytes
    }
    let reserveLeft = drrReservedBytes
    for (const h of records) {
      const s = byProducer.get(h.producer)!
      if (lanes.get(h.producer)![s.offset]?.eventId !== h.eventId)
        throw Error('SELECTION_IS_NOT_A_PREFIX')
      s.offset++
      s.waits.push(nowMs - h.acceptedAtMs)
      const index = pos.get(s.producer)!
      service[index] = service[index]! + h.marginalBytes
      s.servedBytes += h.marginalBytes
      let mode =
        preset === 'amfs_adapt_v1'
          ? 'AMFS'
          : preset === 'bam_like_v1'
            ? 'LANE_GROUP'
            : 'FIFO'
      if (selected.fair) {
        mode = reserveLeft ? 'DRR_RESERVED' : 'DRR_REMAINDER'
        if (reserveLeft) {
          reserveLeft -= h.marginalBytes
          if (reserveLeft < 0) throw Error('INVALID_RESERVED_SERVICE')
          s.reservedBytes += h.marginalBytes
        }
      }
      selections.push({
        eventId: h.eventId,
        producerIndex: index,
        marginalBytes: h.marginalBytes,
        mode,
      })
    }
    if (reserveLeft) throw Error('INVALID_RESERVED_SERVICE')
    if (
      encoded &&
      (encoded.byteLength !== c.bytes ||
        encoded.byteLength !==
          service.reduce((n, b) => n + b, BATCH_OVERHEAD_BYTES))
    )
      throw Error('ENCODED_SIZE_MISMATCH')
    for (const [i, s] of stats.entries()) {
      s.longestGapMs = Math.max(s.longestGapMs, nowMs - s.lastService)
      if (service[i]) s.lastService = nowMs
      else s.opportunitiesWithoutService++
      if (s.offset >= lanes.get(s.producer)!.length)
        throw Error('SATURATED_PREFIX_EXHAUSTED')
    }
    rounds.push({
      nowMs,
      trigger: c.reason,
      selected: records.length,
      encodedBytes: encoded?.byteLength ?? 0,
      batchSha256: encoded ? digest(encoded) : null,
      service,
      drrReservedBytes,
      drrRemainderBytes,
      selections,
    })
  }
  const report = stats.map((s) => {
    const lane = lanes.get(s.producer)!
    const waits = s.waits.sort((a, b) => a - b)
    const last = rounds.at(-1)!.nowMs
    return {
      producer: s.producer,
      weight: s.weight,
      servedBytes: s.servedBytes,
      servedRecords: s.offset,
      reservedBytes: s.reservedBytes,
      censored: lane.length - s.offset,
      oldestCensoredWaitMs: last - lane[s.offset]!.acceptedAtMs,
      conditionalWaitP95Ms: waits[Math.ceil(waits.length * 0.95) - 1] ?? null,
      conditionalWaitMaxMs: waits.at(-1) ?? null,
      longestEligibleNoServiceMs: s.longestGapMs,
      opportunitiesWithoutService: s.opportunitiesWithoutService,
    }
  })
  return {
    preset,
    weightCycle: weights,
    eligibleProducers: stats.length,
    excludedProducers: 0,
    exclusionReasons: {},
    zeroServiceOpportunities: rounds.filter((r) => !r.selected).length,
    starvedProducers: stats.filter((s) => !s.offset).length,
    jain: weightedJain(
      stats.map((s) => ({ bytes: s.servedBytes, weight: s.weight })),
    ),
    reservedJain: weightedJain(
      stats.map((s) => ({ bytes: s.reservedBytes, weight: s.weight })),
    ),
    normalizedMinBytes: Math.min(...stats.map((s) => s.servedBytes / s.weight)),
    normalizedMaxBytes: Math.max(...stats.map((s) => s.servedBytes / s.weight)),
    producers: report,
    rounds,
  }
}
export async function saturatedFairness() {
  const file = readFileSync(
    new URL('../protocol/fairness-micro.json', import.meta.url),
  )
  const plan = planSchema.parse(JSON.parse(file.toString('utf8')))
  const design = study()
  const lanes = new Map<Address, QueueHead[]>(),
    verified = new Map<Bytes32, VerifiedRecord>()
  let rowsSha256 = ''
  const boundary = {
    id: plan.id,
    preloadedEvents: plan.perProducer * plan.producers,
    producers: plan.producers,
    perProducer: plan.perProducer,
    payloadBytesCycle: plan.payloadBytesCycle,
    cases: [],
  }
  const row = {
    id: plan.id,
    arrivalsPerSecond: '0',
    producerCount: plan.producers,
    payloadBytes: 0,
  }
  for await (const rec of cohort(
    row,
    plan.seed,
    plan.content,
    design.version,
    1,
    {
      boundary,
      onVerifiedPreload(e) {
        const r = e.record,
          producer = address(r.producer)
        const lane = lanes.get(producer) ?? []
        const acceptedAtMs = lane.length
        if (
          r.serviceClass !== 2 ||
          r.sequence !== BigInt(acceptedAtMs + 1) ||
          verified.has(e.eventId)
        )
          throw Error('INVALID_PRELOADED_RECORD')
        lane.push({
          acceptedAtMs,
          effectiveDeadlineMs: acceptedAtMs + plan.deadlineFromAcceptanceMs,
          eventId: e.eventId,
          producer,
          laneId: e.laneId,
          sequence: r.sequence,
          previousEventId: bytes32(r.previousEventId),
          marginalBytes:
            encodedBatchSize([(r.payload.length - 2) / 2]) -
            BATCH_OVERHEAD_BYTES,
        })
        lanes.set(producer, lane)
        verified.set(e.eventId, e)
      },
    },
  ))
    if (rec.kind === 'preload-complete') rowsSha256 = rec.preloadedRowsSha256
  if (
    !rowsSha256 ||
    lanes.size !== plan.producers ||
    [...lanes.values()].some((l) => l.length !== plan.perProducer)
  )
    throw Error('INVALID_SNAPSHOT_SHAPE')
  return {
    scenario: plan.id,
    designSha256: design.freezeSha256,
    configSha256: digest(file),
    snapshotSha256: rowsSha256,
    verifiedEvents: verified.size,
    source: 'SIMULATED_SELECTION',
    signedServiceClass: 2,
    finalizedDelivery: null,
    opportunities: plan.decisions,
    series: plan.weightCycles.flatMap((weights) =>
      design.presets.map((p) => replay(plan, p, weights, lanes, verified)),
    ),
  }
}
