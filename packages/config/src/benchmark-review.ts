import {
  executionRow,
  executionOutcome,
  benchmarkProgress,
  benchmarkArtifact,
} from './benchmark-view.js'
import { z } from 'zod'
import {
  benchmarkParameters,
  benchmarkReport,
  policyName,
  fingerprint,
} from './benchmark-view.js'

const uint = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const wei = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const { scenario, content, fee, seed } = benchmarkParameters.shape
const rate = z.string().regex(/^\d+(\.\d+)?$/)
const timeline = z.strictObject({
  warmup: uint,
  steady: uint,
  drain: uint,
  tieOrder: z.array(z.string()),
})
const coreRow = z.strictObject({
  id: scenario,
  arrivalsPerSecond: rate,
  payloadBytes: z.union([
    uint,
    z.strictObject({ bytes: z.array(uint), percent: z.array(uint) }),
  ]),
  producerCount: uint.optional(),
  hotProducer: z
    .strictObject({ index: uint, offeredPercent: uint, lanes: uint })
    .optional(),
  burst: z
    .strictObject({
      everyMs: uint,
      durationMs: uint,
      arrivalsPerSecond: rate,
      firstAtMs: uint,
    })
    .optional(),
  classPercent: z.array(uint).optional(),
  producerWeights: z.array(uint).optional(),
})
export const reviewCatalog = z.strictObject({
  version: z.string(),
  environment: z.literal('LOCAL_SIMULATION'),
  designSha256: fingerprint,
  profiles: z.array(coreRow).nonempty(),
  defaults: z.strictObject({
    producerCount: uint,
    lanesPerProducer: uint,
    producerWeights: z.array(uint),
    classPercent: z.array(uint),
    arrivalModel: z.string(),
    sourceDistribution: z.string(),
    content: z.array(content).nonempty(),
  }),
  seeds: z.strictObject({
    smoke: z.array(seed).nonempty(),
    training: z.array(seed),
    'held-out': z.array(seed),
  }),
  policies: z.array(policyName),
  feeProfiles: z.array(fee),
  timelineMs: timeline,
  maxBudgetWei: wei,
})
export const reviewSelection = z.strictObject({
  profileId: scenario,
  seed,
  content,
  fee,
  preset: z.union([
    policyName,
    z.literal('paired'),
    z.literal('training-grid'),
  ]),
  budgetLimitWei: wei,
})
export type ReviewSelection = z.infer<typeof reviewSelection>
const branch = (transport: 'CALLDATA' | 'BLOB') => {
  const gas = {
    transport: z.literal(transport),
    gasEstimate: wei,
    gasLimit: wei,
  }
  return z.discriminatedUnion('feasible', [
    z.strictObject({
      ...gas,
      feasible: z.literal(true),
      estimatedWei: wei,
      upperWei: wei,
    }),
    z.strictObject({
      ...gas,
      feasible: z.literal(false),
      reason: z.enum([
        'GAS_CAP',
        'ESTIMATE_UNAVAILABLE',
        'FEE_CAP',
        'BUDGET_EXHAUSTED',
        'INSUFFICIENT_BALANCE',
      ]),
    }),
  ])
}
const hash = z.string().regex(/^0x[a-f0-9]{64}$/)
export const preflightReport = z.strictObject({
  version: z.literal('bb1-core-dry-run-v1'),
  environment: z.literal('LOCAL_SIMULATION'),
  fork: z.literal('Prague/Electra'),
  protocolVersion: z.literal(1),
  codecVersion: z.literal(1),
  manifest: benchmarkReport.shape.manifest.extend({
    controlVersion: z.literal(1),
    source: z.literal('SIMULATED_EXOGENOUS'),
    scenario,
    content,
    fee,
    seed: uint,
    presets: z.array(policyName).min(1).max(8),
    horizonMs: uint,
    mode: z.literal('training-grid').optional(),
    configurations: z
      .array(
        z.strictObject({
          preset: policyName,
          timeoutMs: uint.nullable(),
          fillBasisPoints: uint.nullable(),
          journal: z.string(),
        }),
      )
      .optional(),
    resourceProfile: z.literal('CUSTOM_BUDGET').optional(),
    designBudgetWei: wei.optional(),
  }),
  manifestSha256: fingerprint,
  workload: z.strictObject({
    profile: coreRow,
    version: z.string(),
    timelineMs: timeline,
    offered: uint,
    warmup: uint,
    steady: uint,
    payloadBytes: uint,
    offeredRowsSha256: fingerprint,
    cohortGzipSha256: fingerprint,
    cohortGzipBytes: uint,
  }),
  minimumOutputBytes: uint,
  firstSingletonQuote: z
    .strictObject({
      eventId: hash,
      batchBytes: uint,
      header: hash,
      observedAtMs: uint,
      networkGasCap: wei,
      calldata: branch('CALLDATA'),
      blob: branch('BLOB'),
    })
    .nullable(),
  policies: z.array(
    z.strictObject({
      preset: policyName,
      requiredTransport: z.enum(['AUTO', 'CALLDATA', 'BLOB']),
      initialQuoteFeasible: z.boolean(),
    }),
  ),
  startAllowed: z.boolean(),
  reviewSha256: fingerprint,
})
export const diskSnapshot = z.union([
  z.strictObject({
    state: z.enum(['AVAILABLE', 'INSUFFICIENT']),
    availableBytes: wei,
  }),
  z.strictObject({ state: z.literal('UNAVAILABLE'), availableBytes: z.null() }),
])
export const reviewOperation = z.object({
  operationId: z.uuid(),
  action: z.literal('BENCHMARK_DRY_RUN'),
  status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']),
  target: z.object({ profileId: scenario }),
  result: z.object({ reviewId: z.uuid(), storage: diskSnapshot }).nullable(),
})

export const executionDetail = z.object({
  kind: z.literal('EXECUTION'),
  selection: reviewSelection,
  canRerun: z.boolean(),
  run: executionRow,
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  reviewId: z.uuid(),
  review: preflightReport,
  rerunOf: z.uuid().nullable(),
  progress: benchmarkProgress.nullable(),
  outcome: executionOutcome.nullable(),
  error: z
    .string()
    .regex(/^[A-Z_]{1,60}$/)
    .nullable(),
  artifacts: z.array(benchmarkArtifact),
})
