import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  type Bytes32,
} from '@blobbus/protocol'
import {
  priceTransports,
  type GasEstimate,
  type FeeQuote,
  type Funds,
  type Transport,
} from './cost.js'

export interface Predictor {
  bins: number
  rate: bigint
  lastBin: bigint | null
  feeSamples: number
  executionLevel: bigint
  blobLevel: bigint
  lastHead: { number: bigint; hash: Bytes32 } | null
}
export function coldPredictor(): Predictor {
  return {
    bins: 0,
    rate: 0n,
    lastBin: null,
    feeSamples: 0,
    executionLevel: 0n,
    blobLevel: 0n,
    lastHead: null,
  }
}
// Explicit research sensitivity; omitting the parameter preserves the frozen
// production alpha=0.2 integer arithmetic exactly.
const ewma = (level: bigint, sample: bigint, alphaTenths: number) =>
  (BigInt(10 - alphaTenths) * level + BigInt(alphaTenths) * sample) / 10n
function checkAlpha(alphaTenths: number) {
  if (!Number.isInteger(alphaTenths) || alphaTenths < 1 || alphaTenths > 10)
    throw new Error('INVALID_EWMA_ALPHA')
}
export function observeBin(
  s: Predictor,
  bin: bigint,
  acceptedBytes: bigint,
  alphaTenths = 2,
): Predictor {
  checkAlpha(alphaTenths)
  if (bin < 0n || acceptedBytes < 0n) throw new Error('INVALID_RATE_SAMPLE')
  if (s.lastBin !== null && bin <= s.lastBin) return s
  const contiguous = s.lastBin !== null && bin === s.lastBin + 1n
  return {
    ...s,
    lastBin: bin,
    bins: contiguous ? Math.min(s.bins + 1, 5) : 1,
    rate: contiguous ? ewma(s.rate, acceptedBytes, alphaTenths) : acceptedBytes,
  }
}
export function observeHead(
  previous: Predictor,
  head: { number: bigint; hash: Bytes32 },
  execPrice: bigint,
  blobPrice: bigint,
  previousStillCanonical: boolean,
  alphaTenths = 2,
): Predictor {
  checkAlpha(alphaTenths)
  if (head.number < 0n || execPrice < 0n || blobPrice < 0n)
    throw new Error('INVALID_FEE_SAMPLE')
  const s = previousStillCanonical ? previous : coldPredictor()
  if (s.lastHead?.hash === head.hash && s.lastHead.number === head.number)
    return s
  if (s.lastHead && head.number <= s.lastHead.number)
    throw new Error('NONCANONICAL_FEE_SAMPLE')
  return {
    ...s,
    lastHead: { ...head },
    feeSamples: Math.min(s.feeSamples + 1, 3),
    executionLevel: s.feeSamples
      ? ewma(s.executionLevel, execPrice, alphaTenths)
      : execPrice,
    blobLevel: s.feeSamples ? ewma(s.blobLevel, blobPrice, alphaTenths) : blobPrice,
  }
}

export interface WaitInput {
  nowMs: number
  guardMs: number
  globalMinimumDeadlineMs: number | null
  marginalBytes: number
  recordLimitReached: boolean
  quoteFresh: boolean
  flush: boolean
  highWatermark: boolean
  quote: FeeQuote
  funds: Funds
  calldata: GasEstimate | null
  blob: GasEstimate | null
  requiredTransport?: Transport | undefined
}
export interface Forecast {
  horizonMs: number
  marginalBytes: bigint
  estimatedWei: bigint
  transport: Transport
}
const clampFee = (level: bigint, current: bigint) => {
  const low = current / 2n,
    high = current === 0n ? 1n : 2n * current
  return level < low ? low : level > high ? high : level
}
const capacity = MAX_BATCH_BYTES - BATCH_OVERHEAD_BYTES
const min = (a: bigint, b: bigint) => (a < b ? a : b)
export function decideWait(p: Predictor, v: WaitInput) {
  if (
    !Number.isSafeInteger(v.marginalBytes) ||
    v.marginalBytes < 0 ||
    v.marginalBytes > capacity ||
    !Number.isSafeInteger(v.nowMs) ||
    !Number.isSafeInteger(v.guardMs) ||
    v.guardMs < 0 ||
    (v.globalMinimumDeadlineMs !== null &&
      !Number.isSafeInteger(v.globalMinimumDeadlineMs))
  )
    throw new Error('INVALID_PREDICTION_INPUT')
  if (!v.marginalBytes) return { action: 'EMPTY', reason: 'EMPTY' } as const
  if (!v.quoteFresh)
    return { action: 'BLOCKED', reason: 'STALE_QUOTE' } as const
  const costs = priceTransports(
    v.quote,
    v.funds,
    v.calldata,
    v.blob,
    v.requiredTransport,
  )
  if (!costs.selected)
    return {
      action: 'BLOCKED',
      reason: 'BOTH_TRANSPORTS_INFEASIBLE',
      costs,
    } as const
  const publish = (
    reason:
      | 'SCAN_BUDGET_EXHAUSTED'
      | 'DEADLINE_GUARD'
      | 'OPERATOR_FLUSH'
      | 'QUEUE_HIGH_WATERMARK'
      | 'FULL_BATCH'
      | 'NO_SAVINGS',
  ) => ({ action: 'PUBLISH', reason, costs }) as const
  if (v.globalMinimumDeadlineMs === null)
    return publish('SCAN_BUDGET_EXHAUSTED')
  if (v.globalMinimumDeadlineMs <= v.nowMs + v.guardMs)
    return publish('DEADLINE_GUARD')
  if (v.flush) return publish('OPERATOR_FLUSH')
  if (v.highWatermark) return publish('QUEUE_HIGH_WATERMARK')
  if (v.recordLimitReached || v.marginalBytes + 544 > capacity)
    return publish('FULL_BATCH')
  if (p.bins < 5 || p.feeSamples < 3 || !costs.selected.estimatedWei)
    return publish('NO_SAVINGS')
  const b = BigInt(v.marginalBytes),
    length = BigInt(BATCH_OVERHEAD_BYTES) + b
  const forecastQuote = {
    ...v.quote,
    executionPrice: clampFee(p.executionLevel, v.quote.executionPrice),
    blobBaseFee: clampFee(p.blobLevel, v.quote.blobBaseFee),
  }
  const forecasts: Forecast[] = []
  let best: Forecast | undefined
  for (let horizonMs = 1000; horizonMs <= 5000; horizonMs += 1000) {
    if (v.nowMs + horizonMs + v.guardMs >= v.globalMinimumDeadlineMs) break
    const size = min(BigInt(capacity), b + (p.rate * BigInt(horizonMs)) / 1000n)
    const scaled = (gas: bigint) =>
      (gas * (BigInt(BATCH_OVERHEAD_BYTES) + size) + length - 1n) / length
    const calldata = v.calldata
      ? {
          gasEstimate: scaled(v.calldata.gasEstimate),
          gasLimit: scaled(v.calldata.gasLimit),
        }
      : null
    const selected = priceTransports(
      forecastQuote,
      v.funds,
      calldata,
      v.blob,
      v.requiredTransport,
    ).selected
    if (!selected) continue
    const forecast = {
      horizonMs,
      marginalBytes: size,
      estimatedWei: selected.estimatedWei,
      transport: selected.transport,
    }
    forecasts.push(forecast)
    if (
      !best ||
      forecast.estimatedWei * best.marginalBytes < best.estimatedWei * size
    )
      best = forecast
  }
  if (
    !best ||
    100n * best.estimatedWei * b >
      95n * costs.selected.estimatedWei * best.marginalBytes
  )
    return { ...publish('NO_SAVINGS'), forecasts }
  return {
    action: 'WAIT',
    reason: 'EXPECTED_SAVINGS',
    wakeAtMs: v.nowMs + 1000,
    forecast: best,
    forecasts,
    costs,
  } as const
}
