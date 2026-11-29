import { z } from 'zod'

// Pure browser/server contract. New model versions require a new validator;
// simulated results are never accepted by the historical core-result schemas.
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const uint = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const wei = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const note = z.string().min(1).max(2000)
const timestamp = z.iso.datetime()
export const researchPreset = z.enum([
  'calldata_immediate_v1', 'calldata_batched_v1', 'blob_full_timeout_v1',
  'bam_like_v1', 'auto_current_v1', 'edf_drr_auto_v1', 'amfs_adapt_v1', 'blobbus_v1',
])
export const researchExperimentId = z.enum([
  'reference', 'costWait-false', 'transport-blob', 'transport-calldata',
  'selection-edf-only', 'selection-drr-only', 'selection-per-lane-negative-control',
  'normalReservePercent-0', 'normalReservePercent-20', 'normalReservePercent-40',
  'ewmaAlphaTenths-1', 'ewmaAlphaTenths-2', 'ewmaAlphaTenths-5',
  'guardMs-1000', 'guardMs-2000', 'guardMs-5000',
  'archiveVerification-off-diagnostic-only',
  'b6PrefixBytes-8192', 'b6PrefixBytes-32768', 'b6PrefixBytes-65536', 'b6PrefixBytes-126748',
  'adverse-monotone-price-rise', 'adverse-long-sparse-tail', 'adverse-budget-starvation',
])
export const researchSelection = z.strictObject({
  profileId: z.enum(['W1-01', 'W1-1', 'W4-5-1', 'W4-5-100', 'W6-duplicates-1', 'W6-duplicates-10', 'W7-outages']),
  seed: z.literal('1'), content: z.literal('pseudorandom'), fee: z.literal('medium'),
  preset: z.union([researchPreset, z.literal('paired')]),
  experiment: researchExperimentId,
  budgetLimitWei: wei,
})
export type ResearchSelection = z.infer<typeof researchSelection>
export const researchPreflightCommand=researchSelection.extend({reason:z.string().trim().min(1).max(500)})
export const researchStartCommand=z.strictObject({reviewId:z.uuid(),previewSha256:hash,reason:z.string().trim().min(1).max(500)})
export const researchStopCommand=z.strictObject({reason:z.string().trim().min(1).max(500)})
export const researchPolicy = z.strictObject({
  costWait: z.boolean(), transport: z.enum(['AUTO', 'BLOB', 'CALLDATA']),
  selection: z.enum(['EDF-DRR', 'EDF-only', 'DRR-only', 'per-lane-negative-control']),
  normalReservePercent: z.union([z.literal(0), z.literal(20), z.literal(40)]),
  ewmaAlphaTenths: z.union([z.literal(1), z.literal(2), z.literal(5)]),
  guardMs: z.union([z.literal(1000), z.literal(2000), z.literal(5000)]),
  archiveVerification: z.enum(['on', 'off-diagnostic-only']),
  b6PrefixBytes: z.union([z.literal(8192), z.literal(32768), z.literal(65536), z.literal(126748)]),
})
const adverse = z.enum(['monotone-price-rise', 'long-sparse-tail', 'budget-starvation'])
export const researchVariant = z.strictObject({
  id: researchExperimentId,
  factor: z.enum(['reference', 'costWait', 'transport', 'selection', 'normalReservePercent', 'ewmaAlphaTenths', 'guardMs', 'archiveVerification', 'b6PrefixBytes', 'adverse']),
  value: z.union([z.string().max(100), z.number().int(), z.boolean()]),
  targetPresets: z.array(researchPreset).min(1).max(8), policy: researchPolicy,
  adverse: adverse.nullable(), diagnosticOnly: z.boolean(), negativeControl: z.boolean(), equalsReference: z.boolean(),
})
export const researchModelContract = z.strictObject({
  version: z.literal('bb1-research-replay-v1'), source: z.literal('SIMULATED_EXOGENOUS'), catalogVersion: z.literal('bb1-experiments-v1'),
  rpcRetryMs: uint.positive(), archiveRetryMs: uint.positive(), archiveFetchMs: uint.positive(),
  verificationMsPerRecord: uint.positive(), verificationMsPer4096Bytes: uint.positive(),
  faultSemantics: z.strictObject({ rpcUnavailable: note, lostReply: note, reorg: note, archiveUnavailable: note, verification: note, conflict: note }),
  adverse: z.strictObject({
    'monotone-price-rise': z.strictObject({ executionGasUsedPercent: uint.max(100), blobsUsed: uint.max(9) }),
    'long-sparse-tail': z.strictObject({ denseUntilMs: uint, tailRateDivisor: uint.positive() }),
    'budget-starvation': z.strictObject({ totalBudgetWei: wei }),
  }),
})
export const researchCatalog = z.strictObject({
  version: z.literal('bb1-experiments-v1'), model: researchModelContract, designSha256: hash,
  referencePolicy: researchPolicy, variants: z.array(researchVariant).length(24),
  faultScenarios: z.tuple([z.literal('W6-duplicates-1'), z.literal('W6-duplicates-10'), z.literal('W7-outages')]),
  evidenceClass: z.literal('LOCAL_SIMULATION'), qualification: note, catalogSha256: hash,
}).superRefine((c, ctx) => {
  if (new Set(c.variants.map(v => v.id)).size !== 24) ctx.addIssue({code:'custom',message:'DUPLICATE_RESEARCH_VARIANT'})
})
const fault = z.union([
  z.strictObject({kind:z.enum(['rpc-unavailable','lost-response','archive-unavailable']),atMs:uint,durationMs:uint.positive()}),
  z.strictObject({kind:z.literal('pre-final-reorg'),atMs:uint,depth:uint.positive()}),
])
const guarantee = z.enum(['MODELED_VERIFIED_READER','DIAGNOSTIC_UNVERIFIED_READER'])
// Frozen core resources/header metadata are preserved, while security-sensitive
// version, invocation, scope, policies and provenance are validated explicitly.
export const researchManifest = z.looseObject({
  version:z.literal('bb1-research-replay-v1'),baseModelVersion:z.literal('bb1-core-sender-v1'),
  source:z.literal('SIMULATED_EXOGENOUS'),controlVersion:z.literal(1),
  runtimeSha256:hash,lockfileSha256:hash,modelSha256:hash,designSha256:hash,traceSha256:hash,calibrationSha256:hash,
  node:z.string().max(50),blobExecutionGas:wei,
  scenario:z.string().regex(/^W[1-7]-[A-Za-z0-9-]+$/),baseScenario:z.string().regex(/^W[1-5]-[A-Za-z0-9-]+$/),
  seed:uint,content:z.enum(['pseudorandom','zero80']),fee:z.enum(['low','medium','high']),
  presets:z.array(researchPreset).min(1).max(8),horizonMs:uint.positive(),
  resources:z.looseObject({totalBudgetWei:wei,startingBalanceWei:wei,maxFeePerGasWei:wei,maxFeePerBlobGasWei:wei,queueCap:uint.positive(),producerCap:uint.positive()}),
  offeredRow:z.record(z.string(),z.json()),
  research:z.strictObject({catalogVersion:z.literal('bb1-experiments-v1'),catalogSha256:hash,experiment:researchVariant,
    model:researchModelContract,failure:z.strictObject({id:z.string().max(100),base:z.string().max(100),faults:z.array(fault).max(32)}),
    inputTransformation:z.strictObject({denseUntilMs:uint,tailRateDivisor:uint.positive()}).nullable(),guarantee,experimentSha256:hash}),
  invocation:z.strictObject({args:z.array(z.string().max(100)).length(5),options:z.strictObject({experiment:researchExperimentId,budgetLimitWei:wei.optional()})}),
})
const counts=z.record(z.string().regex(/^[A-Za-z0-9_]+$/),uint)
export const researchMetrics=z.strictObject({
  offered:uint,validOffered:uint,invalidOffered:uint,accepted:uint,unaccepted:uint,dispatched:uint,
  canonicalFinalized:uint,uniqueFinalized:uint,uniqueFinalizedPayloadBytes:uint,finalizedEventIdsSha256:hash,
  applied:uint,diagnosticApplied:uint,applicationCensored:uint,dispatchCensored:uint,rpcTimeUnknownConfirmed:uint,
  due:uint,misses:uint,missesIsUpperBound:z.literal(true),deadlineUnknown:uint,retries:uint,backlog:uint,blocked:uint,
  conditionalAcceptedToRpcP95Ms:uint.nullable(),conditionalOutboxToApplicationP95Ms:uint.nullable(),
  conditionalFirstInclusionToVerificationP95Ms:uint.nullable(),conditionalFinalityToApplicationP95Ms:uint.nullable(),
}).superRefine((m,ctx)=>{
  if(m.applied+m.applicationCensored!==m.offered || m.accepted+m.unaccepted!==m.offered || m.uniqueFinalized>m.canonicalFinalized || m.applied>m.uniqueFinalized)
    ctx.addIssue({code:'custom',message:'INVALID_RESEARCH_COVERAGE'})
})
export const researchPolicyResult=z.strictObject({
  preset:researchPreset,policy:researchPolicy,completeness:z.enum(['COMPLETE','CENSORED','UNRESOLVED']),financialStatus:z.enum(['SETTLED','UNRESOLVED']),
  requests:uint,uniqueOffered:uint,duplicateResponses:uint,warmup:researchMetrics,steady:researchMetrics,
  refusals:counts,faultsObserved:counts,decisions:counts,finalizedWei:wei,provisionalWei:wei,upperReservedWei:wei,paidTransactions:uint,
  paidSubtotalsWei:z.strictObject({data:wei,revert:wei,duplicate:wei}),transportWei:z.strictObject({BLOB:wei,CALLDATA:wei}),
  backlog:uint,blockedLanes:uint,serviceByProducer:z.array(z.strictObject({producer:z.string().regex(/^0x[a-f0-9]{40}$/),bytes:uint,drrBytes:uint,edfBytes:uint,records:uint})).max(1000),
  readerGuarantee:guarantee,unmined:uint,provisional:uint,unknown:uint,orphanedOccurrences:uint,
}).superRefine((r,ctx)=>{
  if(BigInt(r.paidSubtotalsWei.data)+BigInt(r.paidSubtotalsWei.revert)+BigInt(r.paidSubtotalsWei.duplicate)!==BigInt(r.finalizedWei)
    || BigInt(r.transportWei.BLOB)+BigInt(r.transportWei.CALLDATA)!==BigInt(r.finalizedWei)
    || r.warmup.offered+r.steady.offered!==r.uniqueOffered
    || (r.readerGuarantee==='DIAGNOSTIC_UNVERIFIED_READER' && r.warmup.uniqueFinalized+r.steady.uniqueFinalized!==0))
    ctx.addIssue({code:'custom',message:'INVALID_RESEARCH_TOTALS'})
})
const stop=z.strictObject({phase:z.enum(['GENERATING','DRAINING']),atMs:uint,offered:uint})
export const researchResult=z.strictObject({
  version:z.literal('bb1-research-result-v1'),status:z.enum(['COMPLETED','STOPPED']),stop:stop.optional(),
  source:z.literal('SIMULATED_EXOGENOUS'),evidenceClass:z.literal('LOCAL_SIMULATION'),manifestSha256:hash,experimentSha256:hash,inputDigest:hash,offered:uint,
  files:z.array(z.strictObject({file:z.string().regex(/^[a-z0-9_.-]+\.jsonl\.gz$/),lines:uint,sha256:hash,rawSha256:hash})).min(2).max(9),
  results:z.array(researchPolicyResult).min(1).max(8),
}).superRefine((r,ctx)=>{
  if((r.status==='STOPPED')!==!!r.stop||r.results.some(v=>v.requests!==r.offered))ctx.addIssue({code:'custom',message:'INVALID_RESEARCH_TERMINAL_RESULT'})
})
export const researchReport=z.strictObject({
  version:z.literal('bb1-research-report-v1'),source:z.literal('SIMULATED_EXOGENOUS'),evidenceClass:z.literal('LOCAL_SIMULATION'),
  manifest:researchManifest,result:researchResult,resultSha256:hash,replayStatus:z.literal('NOT_CHECKED_BY_REPORT_COMMAND'),qualification:note,
})
export type ResearchReport=z.infer<typeof researchReport>
export const researchPreview=z.strictObject({
  version:z.literal('bb1-research-preview-v1'),environment:z.literal('LOCAL_SIMULATION'),source:z.literal('SIMULATED_EXOGENOUS'),
  manifest:researchManifest,manifestSha256:hash,
  workload:z.strictObject({offered:uint,uniqueEventIds:uint,warmupRequests:uint,steadyRequests:uint,offeredRowsSha256:hash,cohortGzipSha256:hash,cohortGzipBytes:uint,injections:counts}),
  failureTimeline:z.array(z.union([
    z.strictObject({observedAtMs:uint,kind:z.enum(['rpc-unavailable','lost-response','archive-unavailable']),state:z.enum(['start','end'])}),
    z.strictObject({observedAtMs:uint,kind:z.literal('pre-final-reorg'),depth:uint.positive()}),
  ])).max(64),
  policies:z.array(z.strictObject({preset:researchPreset,policy:researchPolicy})).min(1).max(8),
  qualification:note,budgetFeasibility:z.literal('EVALUATED_PER_DECISION'),previewSha256:hash,
})
export type ResearchPreview=z.infer<typeof researchPreview>
const errorCode=z.string().regex(/^[A-Z][A-Z0-9_]{1,100}$/).nullable()
export const researchPreflight=z.strictObject({
  reviewId:z.uuid(),status:z.enum(['PENDING','RUNNING','READY','FAILED']),selection:researchSelection,
  actorId:z.uuid(),createdAt:timestamp,finishedAt:timestamp.nullable(),expiresAt:timestamp,
  preview:researchPreview.nullable(),error:errorCode,
  evidenceClass:z.literal('LOCAL_SIMULATION'),purpose:z.literal('DIAGNOSTIC_SMOKE'),
})
export type ResearchPreflight=z.infer<typeof researchPreflight>
export const researchProgress=z.strictObject({
  startedAt:timestamp,sampledAt:timestamp,elapsedMs:uint,phase:z.enum(['GENERATING','DRAINING','RECONCILING','WRITING']),modelTimeMs:uint,offered:uint,plannedOffers:z.null(),
  policies:z.array(z.strictObject({journal:researchPreset,requests:uint,uniqueOffered:uint,accepted:uint,applied:uint,diagnosticApplied:uint,refusalAttempts:uint,unmined:uint,provisional:uint,unknown:uint,orphanedOccurrences:uint})).max(8),
})
export const researchVerification=z.strictObject({
  status:z.enum(['PENDING','VERIFIED','FAILED','UNAVAILABLE']),resultSha256:hash.nullable(),checkedAt:timestamp.nullable(),error:errorCode,
})
export const researchRunView=z.strictObject({
  runId:z.uuid(),reviewId:z.uuid(),actorId:z.uuid(),selection:researchSelection,
  lifecycle:z.enum(['PREPARING','RUNNING','STOPPING','COMPLETED','STOPPED','FAILED']),
  createdAt:timestamp,startedAt:timestamp.nullable(),finishedAt:timestamp.nullable(),
  error:errorCode,progress:researchProgress.nullable(),resultSha256:hash.nullable(),
  verification:researchVerification,evidenceClass:z.literal('LOCAL_SIMULATION'),purpose:z.literal('DIAGNOSTIC_SMOKE'),
  reportUrl:z.string().regex(/^\/bff\/v1\/research-benchmarks\/runs\/[0-9a-f-]+\/report$/).nullable(),
})
export type ResearchRunView=z.infer<typeof researchRunView>
export const researchCapabilities=z.strictObject({
  version:z.literal('bb1-research-api-v1'),catalog:researchCatalog,
  allowedProfiles:z.array(researchSelection.shape.profileId).min(1).max(7),
  limits:z.strictObject({seed:z.literal('1'),content:z.literal('pseudorandom'),fee:z.literal('medium'),maxBudgetWei:wei,maxOffered:uint,maxPolicyOffers:uint,maxParallelRuns:z.literal(1),maxRunMs:uint,maxOutputBytes:uint,reviewExpiresMs:uint}),
  canRun:z.boolean(),evidenceClass:z.literal('LOCAL_SIMULATION'),purpose:z.literal('DIAGNOSTIC_SMOKE'),
})
