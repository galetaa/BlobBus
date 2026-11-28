import { BATCH_OVERHEAD_BYTES, MAX_BATCH_BYTES } from '@blobbus/protocol'
import { compareHeads, type QueueHead } from '@blobbus/scheduler'
import {
  laneGroup,
  packBaseline,
  requiredTransport,
  packGroups,
  type PackingOptions,
  type Candidate,
} from './baselines.js'

// Integer nanounits round down. Assign the normalization remainder to size
// so weights sum to one, including the initial rounded thirds.
const scale = 1000000000n
const capacity = BigInt(MAX_BATCH_BYTES - BATCH_OVERHEAD_BYTES)
type Weights = readonly [bigint, bigint, bigint]
export interface ScoreState {
  round: number
  weights: Weights
}
export function initialScore(): ScoreState {
  return {
    round: -1,
    weights: [scale / 3n, scale / 3n, scale - 2n * (scale / 3n)],
  }
}
function ratio(value: bigint, denominator: bigint) {
  return denominator ? (value * scale) / denominator : 0n
}
function compare(a: bigint, b: bigint) {
  return a < b ? -1 : a > b ? 1 : 0
}
function normalize(weights: Weights): Weights {
  const total = weights[0] + weights[1] + weights[2]
  const a = ratio(weights[0], total),
    b = ratio(weights[1], total)
  return [a, b, scale - a - b]
}
function range(values: bigint[]) {
  let min = values[0]!,
    max = min
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  return { min, max }
}

export function scorePrefixes(
  prefixes: readonly (readonly QueueHead[])[],
  options: PackingOptions,
  previous: ScoreState,
  prefixBytes = 32768,
  bids: ReadonlyMap<string, bigint> = new Map(),
) {
  if (![8192, 32768, 65536, 126748].includes(prefixBytes))
    throw Error('INVALID_SCORE_PREFIX')
  if (
    previous.weights.some((v) => v < 0n) ||
    previous.weights.reduce((a, b) => a + b, 0n) !== scale ||
    !Number.isSafeInteger(previous.round) ||
    previous.round < -1
  )
    throw Error('INVALID_SCORE_STATE')
  const trigger = packBaseline('blob_full_timeout_v1', prefixes, options)
  const round = Math.floor(options.nowMs / 1000)
  if (previous.round > round) throw Error('INVALID_SCORE_ROUND')
  const contenders = prefixes
    .filter((p) => p.length)
    .map((p) => {
      const group = laneGroup(p, options.nowMs, prefixBytes),
        first = p[0]!
      const bid = bids.get(first.laneId) ?? 1n
      if (bid < 0n || bid >= 1n << 64n) throw Error('INVALID_SCORE_BID')
      return {
        ...group,
        bid,
        waiting: BigInt(
          Math.floor((options.nowMs - first.acceptedAtMs) / 1000),
        ),
      }
    })
  if (!contenders.length)
    return { candidate: trigger, state: previous, scores: [] }
  const bidRange = range(contenders.map((v) => v.bid))
  const waits = contenders.map((v) => v.waiting).sort(compare),
    waitRange = range(waits)
  let weights = previous.weights
  if (round !== previous.round && previous.round !== -1) {
    const n = BigInt(contenders.length)
    const medianTwice =
      waits[Math.floor((waits.length - 1) / 2)]! +
      waits[Math.floor(waits.length / 2)]!
    const bidTarget = ratio(
      contenders.reduce((a, c) => a + c.bid, 0n),
      n * bidRange.max,
    )
    const waitTarget = ratio(medianTwice, 20n)
    const sizeTarget = ratio(
      contenders.reduce((a, c) => a + BigInt(c.bytes), 0n),
      n * capacity,
    )
    const updated: Weights = [
      (5n * weights[0] + 5n * bidTarget) / 10n,
      (9n * weights[1] + waitTarget) / 10n,
      (7n * weights[2] + 3n * sizeTarget) / 10n,
    ]
    if (updated.some((v) => v > 0n)) weights = normalize(updated)
  }
  const ranked = contenders
    .map((c) => {
      const b = ratio(c.bid - bidRange.min, bidRange.max - bidRange.min)
      const w = ratio(c.waiting - waitRange.min, waitRange.max - waitRange.min)
      const s = ratio(BigInt(c.bytes), capacity)
      return {
        ...c,
        score: (weights[0] * b + weights[1] * w + weights[2] * s) / scale,
      }
    })
    .sort(
      (a, b) =>
        compare(b.score, a.score) ||
        compareHeads(a.records[0]!, b.records[0]!, -Infinity),
    )
  const candidate: Candidate = {
    ...packGroups(ranked),
    reason: trigger.reason,
    requiredTransport: requiredTransport('amfs_adapt_v1')!,
  }
  const scores = ranked.map((c) => ({
    laneId: c.records[0]!.laneId,
    first: c.records[0]!.eventId,
    last: c.records.at(-1)!.eventId,
    bytes: c.bytes,
    bid: c.bid,
    waitRounds: c.waiting,
    score: c.score,
  }))
  return { candidate, state: { round, weights }, scores }
}
