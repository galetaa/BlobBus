import { z } from 'zod'
import { benchmarkPolicy, fingerprint } from './benchmark-view.js'

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const time = count.nullable()
const distribution = z
  .object({
    count,
    min: time,
    p50: time,
    p90: time,
    p95: time,
    p99: time,
    max: time,
    p99Unstable: z.boolean(),
    observationsAtOrAboveP99Rank: count,
  })
  .refine((s) => {
    const ranks = [s.min, s.p50, s.p90, s.p95, s.p99, s.max]
    const present = ranks.filter((n): n is number => n !== null)
    const expectedTail = s.count ? s.count - Math.ceil(s.count * 0.99) + 1 : 0
    const unstable = s.count < 10000
    const ordered = present.every(
      (value, i) => i === 0 || value >= present[i - 1]!,
    )
    return (
      s.p99Unstable === unstable &&
      s.observationsAtOrAboveP99Rank === expectedTail &&
      present.length === (s.count ? ranks.length : 0) &&
      ordered
    )
  })
const phase = benchmarkPolicy.shape.steady.extend({
  uniqueFinalizedPayloadBytes: count,
  unaccepted: count,
  backlog: count,
  backlogBytes: count,
  oldestBacklogAgeMs: time,
  retries: count,
  dispatchCensored: count,
  applied: count,
  pendingDeadline: count,
  conditionalLatencyMs: z.object({
    outboxToAdmission: distribution,
    outboxToRpc: distribution,
    acceptedToRpc: distribution,
    rpcToInclusion: distribution,
    inclusionToFinality: distribution,
    outboxToApplication: distribution,
  }),
})
const journal = z.string().regex(/^[a-z0-9_.-]{1,100}$/)
const transportTotals = z
  .object({
    batches: count,
    records: count,
    encodedBytes: count,
    payloadBytes: count,
    minEncodedBytes: time,
    maxEncodedBytes: time,
  })
  .refine((t) => {
    if (!t.batches)
      return (
        t.records === 0 &&
        t.encodedBytes === 0 &&
        t.payloadBytes === 0 &&
        t.minEncodedBytes === null &&
        t.maxEncodedBytes === null
      )
    return (
      t.records >= t.batches &&
      t.payloadBytes <= t.encodedBytes &&
      t.minEncodedBytes !== null &&
      t.maxEncodedBytes !== null &&
      t.minEncodedBytes > 0 &&
      t.minEncodedBytes <= t.maxEncodedBytes &&
      t.minEncodedBytes * t.batches <= t.encodedBytes &&
      t.encodedBytes <= t.maxEncodedBytes * t.batches
    )
  })
const classBytes = z.object({ urgent: count, standard: count, bulk: count })
const transportGroup = z.object({
  BLOB: transportTotals,
  CALLDATA: transportTotals,
})
export const publicationService = z.object({
  layout: z.object({
    abiCapacity: count.positive(),
    physicalBytes: count.positive(),
    frameBytes: count,
    fieldPaddingBytes: count,
  }),
  rpcAccepted: transportGroup,
  finalized: transportGroup,
  producers: z
    .array(
      z.object({
        producer: z.string().regex(/^0x[0-9a-f]{40}$/),
        offered: count,
        selected: count,
        selectedBytes: count,
        edfBytes: count,
        drrBytes: count,
        drrReservedBytes: count,
        drrRemainderBytes: count,
        drrUnclassifiedBytes: count,
        selectedByClass: classBytes,
        finalizedByClass: classBytes,
        otherBytes: count,
        finalized: count,
        finalizedBytes: count,
      }),
    )
    .max(4096),
})
const policy = benchmarkPolicy.extend({
  publication: publicationService.optional(),
  warmup: phase,
  steady: phase,
  financialStatus: z.enum(['SETTLED', 'UNRESOLVED']),
  refusals: z.partialRecord(
    z.enum([
      'PREDECESSOR_UNKNOWN',
      'GLOBAL_BACKLOG_FULL',
      'PRODUCER_BACKLOG_FULL',
      'URGENT_QUOTA_EXCEEDED',
    ]),
    count,
  ),
})
const provenance = z.object({
  source: z.literal('SIMULATED_EXOGENOUS'),
  status: z.enum(['COMPLETED', 'STOPPED']),
  manifestSha256: fingerprint,
})
export const benchmarkAnalysis = provenance.extend({
  resultSha256: fingerprint,
  policies: z.array(policy.extend({ journal })).min(1).max(100),
})
const result = provenance.extend({
  results: z
    .array(policy.extend({ configuration: z.object({ journal }).optional() }))
    .min(1)
    .max(100),
})
export function projectAnalysis(raw: unknown, resultSha256: string) {
  const { results, ...source } = result.parse(raw)
  return benchmarkAnalysis.parse({
    ...source,
    resultSha256,
    policies: results.map(({ configuration, ...p }) => ({
      ...p,
      journal: configuration?.journal ?? p.preset,
    })),
  })
}
