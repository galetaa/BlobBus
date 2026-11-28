import { z } from 'zod'

export const fingerprint = z.string().regex(/^[0-9a-f]{64}$/)
const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const policyName = z.enum([
  'calldata_immediate_v1',
  'calldata_batched_v1',
  'blob_full_timeout_v1',
  'bam_like_v1',
  'auto_current_v1',
  'edf_drr_auto_v1',
  'amfs_adapt_v1',
  'blobbus_v1',
])
const completeness = z.enum(['COMPLETE', 'CENSORED', 'UNRESOLVED'])
const phase = z.object({
  offered: count,
  accepted: count,
  dispatched: count,
  uniqueFinalized: count,
  due: count,
  misses: count,
  applicationCensored: count,
  conditionalAcceptedToRpcP95Ms: count.nullable(),
})
export const benchmarkPolicy = z.object({
  preset: policyName,
  completeness,
  warmup: phase,
  steady: phase,
  unmined: count,
  provisional: count,
  finalizedWei: decimal,
  provisionalWei: decimal,
  upperReservedWei: decimal,
})
export const benchmarkParameters = z.object({
  scenario: z.string().regex(/^W[1-5]-[a-zA-Z0-9-]{1,48}$/),
  seed: decimal,
  content: z.enum(['zero80', 'pseudorandom']),
  fee: z.enum(['low', 'medium', 'high']),
  horizonMs: count,
  environment: z.literal('LOCAL_SIMULATION'),
  source: z.literal('SIMULATED_EXOGENOUS'),
})
export const benchmarkSummary = benchmarkParameters.extend({
  lifecycle: z.literal('COMPLETED'),
  completeness,
  offered: count,
  unresolvedAttempts: count,
  policyCount: count,
})
export const benchmarkRow = benchmarkSummary.extend({
  runId: z.uuid(),
  appId: hash,
  createdAt: z.iso.datetime(),
})
export const executionRow = benchmarkParameters.extend({
  kind: z.literal('EXECUTION'),
  runId: z.uuid(),
  appId: hash,
  createdAt: z.iso.datetime(),
  lifecycle: z.enum([
    'PREPARING',
    'RUNNING',
    'STOPPING',
    'COMPLETED',
    'STOPPED',
    'FAILED',
  ]),
  completeness: completeness.nullable(),
  offered: count.nullable(),
})
export const listedBenchmark = z.union([executionRow, benchmarkRow])
export const benchmarkProgress = z.object({
  startedAt: z.iso.datetime(),
  sampledAt: z.iso.datetime(),
  elapsedMs: count,
  phase: z.enum(['GENERATING', 'DRAINING', 'RECONCILING', 'WRITING']),
  modelTimeMs: count,
  offered: count,
  plannedOffers: count.nullable(),
  policies: z
    .array(
      z.object({
        journal: z.string().regex(/^[a-z0-9_.-]{1,100}$/),
        accepted: count,
        refusalAttempts: count,
        dispatched: count,
        included: count,
        finalized: count,
        applied: count,
        unmined: count,
        provisional: count,
      }),
    )
    .max(100),
})
export const executionOutcome = z.object({
  resultSha256: fingerprint,
  manifestSha256: fingerprint,
  reviewSha256: fingerprint,
  inputDigest: fingerprint,
  offered: count,
  completeness,
  stop: z
    .object({
      phase: z.enum(['GENERATING', 'DRAINING']),
      atMs: count,
      offered: count,
    })
    .optional(),
  policies: z
    .array(
      benchmarkPolicy.extend({
        journal: z.string().regex(/^[a-z0-9_.-]{1,100}$/),
      }),
    )
    .min(1)
    .max(100),
})
export const executionOperation = z.object({
  operationId: z.uuid(),
  runId: z.uuid(),
  status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']),
})
export const benchmarkPage = z.object({
  items: z.array(listedBenchmark),
  snapshotAt: z.iso.datetime(),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
})
export const benchmarkReport = z.object({
  summary: benchmarkSummary,
  sourceCommit: z.string().regex(/^[0-9a-f]{40}$/),
  resultSha256: fingerprint,
  manifestSha256: fingerprint,
  offeredRowsSha256: fingerprint,
  workloadAppId: hash,
  workloadChainId: decimal,
  workloadRegistry: z.string().regex(/^0x[0-9a-f]{40}$/),
  manifest: z.object({
    version: z.string().regex(/^[a-z0-9-]{1,64}$/),
    node: z.string().regex(/^v[0-9.]+$/),
    runtimeSha256: fingerprint,
    lockfileSha256: fingerprint,
    modelSha256: fingerprint,
    designSha256: fingerprint,
    traceSha256: fingerprint,
    calibrationSha256: fingerprint,
    blobExecutionGas: decimal,
    presets: z.array(policyName).length(8),
    resources: z.object({
      unresolvedNonceFamiliesPerPayer: count,
      releaseNonceOn: z.literal('canonical mined'),
      globalUrgentBurstBytes: count,
      globalUrgentRateBytesPerS: count,
      producerUrgentRateBytesPerS: count,
      producerUrgentBurstBytes: count,
      guardMs: count,
      deadlineMs: z.array(count).length(3),
      maxBatchBytes: count,
      maxBlobsPerTransaction: count,
      maxRecords: count,
      normalReservePercent: count,
      feeReplacementPolicy: z.literal(
        'same fee caps for all presets; repricing only through common sender',
      ),
      totalBudgetWei: decimal,
      startingBalanceWei: decimal,
      maxFeePerGasWei: decimal,
      maxFeePerBlobGasWei: decimal,
      queueCap: count,
      producerCap: count,
    }),
  }),
  policies: z.array(benchmarkPolicy).min(1).max(8),
})
const artifactFields = z.object({
  id: z.uuid(),
  sha256: fingerprint,
  byteLength: decimal,
  createdAt: z.iso.datetime(),
  downloadUrl: z
    .string()
    .regex(
      /^\/v1\/control\/benchmark-runs\/[0-9a-f-]{36}\/artifacts\/[0-9a-f-]{36}\/download$/,
    ),
})
export const benchmarkArtifact = z.discriminatedUnion('kind', [
  artifactFields.extend({
    kind: z.literal('SIMULATION_SUMMARY'),
    mediaType: z.literal('application/json'),
    requiresPayloadScope: z.literal(false),
  }),
  artifactFields.extend({
    kind: z.literal('SIMULATION_RESULT'),
    mediaType: z.literal('application/json'),
    requiresPayloadScope: z.literal(false),
  }),
  artifactFields.extend({
    kind: z.literal('RESEARCH_BUNDLE'),
    mediaType: z.literal('application/zip'),
    requiresPayloadScope: z.boolean(),
  }),
])
export const benchmarkExportOperation = z.object({
  operationId: z.uuid(),
  status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']),
  target: z.object({ runId: z.uuid() }),
  result: z.object({ artifactId: z.uuid() }).nullable(),
})
export const benchmarkDetail = z.object({
  run: benchmarkRow,
  report: benchmarkReport,
  artifacts: z.array(benchmarkArtifact),
})
