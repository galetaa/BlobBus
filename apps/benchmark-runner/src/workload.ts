import { randomStream } from './random.js'

export interface CoreRow {
  id: string
  arrivalsPerSecond: string
  payloadBytes: number | { bytes: number[]; percent: number[] }
  producerCount?: number
  hotProducer?: { index: number; offeredPercent: number; lanes: number }
  burst?: {
    everyMs: number
    durationMs: number
    arrivalsPerSecond: string
    firstAtMs: number
  }
  classPercent?: number[]
  producerWeights?: number[]
  // Versioned adverse experiment only; frozen W1-W8 inputs omit this property.
  sparseTail?: { fromMs: number; rateDivisor: number }
}
export type Content = 'pseudorandom' | 'zero80'
export function* offered(
  row: CoreRow,
  seed: number,
  horizonMs: number,
  version: string,
) {
  const source = (name: string) => randomStream(version, seed, row.id, name)
  const arrivals = source('arrivals'),
    producer = source('producer'),
    streams = source('lane'),
    size = source('size'),
    priority = source('serviceClass')
  const n = row.producerCount ?? 20
  function sample(percent: number[], v: number) {
    let cumulative = 0
    for (const [i, p] of percent.entries()) {
      cumulative += p
      if (v < cumulative) return i
    }
    throw Error('INVALID_DISTRIBUTION')
  }
  let instant = 0
  for (let ordinal = 1; ; ordinal++) {
    // Integrate exponential inter-arrival hazard across deterministic burst
    // boundaries. A waiting interval can straddle several intensity changes.
    let hazard = -Math.log1p(-arrivals.openUnit())
    while (instant < horizonMs) {
      let rate = Number(row.arrivalsPerSecond),
        boundary = horizonMs
      if (row.burst) {
        const b = row.burst
        if (instant < b.firstAtMs) boundary = Math.min(boundary, b.firstAtMs)
        else {
          const cycle =
            b.firstAtMs +
            Math.floor((instant - b.firstAtMs) / b.everyMs) * b.everyMs
          const phase = instant - cycle
          if (phase < b.durationMs) {
            rate = Number(b.arrivalsPerSecond)
            boundary = Math.min(boundary, cycle + b.durationMs)
          } else boundary = Math.min(boundary, cycle + b.everyMs)
        }
      }
      if (row.sparseTail) {
        if (instant < row.sparseTail.fromMs)
          boundary = Math.min(boundary, row.sparseTail.fromMs)
        else {
          rate = Number(row.arrivalsPerSecond) / row.sparseTail.rateDivisor
          boundary = horizonMs
        }
      }
      const capacity = ((boundary - instant) * rate) / 1000
      if (hazard < capacity) {
        instant += (hazard * 1000) / rate
        break
      }
      hazard -= capacity
      instant = boundary
    }
    if (instant >= horizonMs) return
    const hot = row.hotProducer
    const producerIndex = hot
      ? producer.below(100) < hot.offeredPercent
        ? hot.index
        : 1 + producer.below(n - 1)
      : producer.below(n)
    const count = hot && producerIndex === hot.index ? hot.lanes : 1
    const payload = row.payloadBytes
    yield {
      ordinal,
      offeredAtMs: Math.floor(instant),
      producerIndex,
      laneIndex: streams.below(count),
      payloadBytes:
        typeof payload === 'number'
          ? payload
          : payload.bytes[sample(payload.percent, size.below(100))]!,
      serviceClass:
        1 + sample(row.classPercent ?? [10, 60, 30], priority.below(100)),
    }
  }
}

export function payloadBytes(
  version: string,
  scenario: string,
  seed: number,
  ordinal: number,
  size: number,
  content: Content,
) {
  const rng = randomStream(
    version,
    seed,
    scenario,
    'payload/' + content + '/' + ordinal,
  )
  const data = new Uint8Array(size)
  if (content === 'pseudorandom') return rng.fill(data)
  // Choose exactly ceil(n/5) nonzero positions without replacement.
  const positions = Uint16Array.from({ length: size }, (_, i) => i)
  for (let i = 0; i < Math.ceil(size / 5); i++) {
    const j = i + rng.below(size - i),
      at = positions[j]!
    positions[j] = positions[i]!
    data[at] = 1 + rng.below(255)
  }
  return data
}

export interface BoundaryScenario {
  id: string
  preloadedEvents: number
  producers: number
  perProducer: number
  payloadBytesCycle: number[]
  cases: string[]
}

// Deliberately bypass modeled admission in W8. Position zero is a loaded
// queue snapshot and has no offered-throughput or admission-latency sample.
export function* preloadedPoints(b: BoundaryScenario) {
  if (b.preloadedEvents !== b.producers * b.perProducer)
    throw Error('INVALID_PRELOAD_SIZE')
  for (let i = 0; i < b.preloadedEvents; i++) {
    const producerIndex = i % b.producers,
      sequenceIndex = Math.floor(i / b.producers)
    yield {
      ordinal: i + 1,
      offeredAtMs: 0,
      producerIndex,
      laneIndex: 0,
      serviceClass: 2,
      payloadBytes:
        b.payloadBytesCycle[
          (sequenceIndex + producerIndex) % b.payloadBytesCycle.length
        ]!,
    }
  }
}
