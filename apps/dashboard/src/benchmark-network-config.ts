import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { publishEventSchema } from '@blobbus/config'

export const networkSource = z.enum(['LOCAL_EL_CL', 'TESTNET'])
const decimal = z.string().max(78).regex(/^(0|[1-9][0-9]*)$/)
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const hash = z.string().regex(/^0x[a-f0-9]{64}$/)
const address = z.string().regex(/^0x[a-f0-9]{40}$/)
const id = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/)
const file = z.string().max(4096).refine(isAbsolute)
const origin = z.string().max(2048).refine((s) => {
  try {
    const u = new URL(s)
    return !u.username && !u.password && !u.search && !u.hash && u.pathname === '/' &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
  } catch { return false }
})

// Only operator-owned files configure endpoints or credentials. No URL/key/path is
// accepted in the browser selection. Signed inputs are immutable, never generated
// by an HTTP request or regenerated after an unknown admission outcome.
export const networkEnvironment = z.strictObject({
  id,
  label: z.string().min(1).max(120),
  source: networkSource,
  enabled: z.boolean(),
  allowSpend: z.boolean(),
  publisherOrigin: origin,
  readerOrigin: origin,
  publisherCredentialFile: file,
  readerCredentialFile: file,
  publisherControlCredentialFile: file,
  deploymentManifestFile: file,
  deploymentManifestSha256: fingerprint,
  elUrlFile: file,
  clUrlFile: file,
  rpcSourceId: z.string().regex(/^[A-Za-z0-9_.-]{1,96}$/),
  consensusGenesisValidatorsRoot: hash,
  policyDigest: fingerprint,
  payer: address,
  maxBudgetWei: decimal,
  releaseCommit: z.string().regex(/^[a-f0-9]{40}$/),
  dedicatedPayer: z.literal(true),
  pollIntervalMs: z.number().int().min(1000).max(30000).default(5000),
  drainTimeoutMs: z.number().int().min(1000).max(3600000).default(600000),
  maxScanBlocks: z.number().int().min(1).max(4096).default(2048),
  workloads: z.array(z.strictObject({ id, label: z.string().min(1).max(120), file, sha256: fingerprint })).min(1).max(32),
}).superRefine((e, context) => {
  if (new Set(e.workloads.map((w) => w.id)).size !== e.workloads.length)
    context.addIssue({ code: 'custom', message: 'Duplicate workload id' })
  if (e.publisherOrigin === e.readerOrigin)
    context.addIssue({ code: 'custom', message: 'Independent reader required' })
})
export const networkConfiguration = z.strictObject({
  version: z.literal(1),
  environments: z.array(networkEnvironment).max(16),
}).superRefine((v, context) => {
  if (new Set(v.environments.map((e) => e.id)).size !== v.environments.length)
    context.addIssue({ code: 'custom', message: 'Duplicate environment id' })
  if (new Set(v.environments.map((e) => e.payer)).size !== v.environments.length)
    context.addIssue({ code: 'custom', message: 'Each environment needs its own payer' })
})
export const networkWorkload = z.strictObject({
  version: z.literal('network-workload-v1'),
  seed: decimal,
  durationMs: z.number().int().min(1).max(3600000),
  warmupMs: z.number().int().min(0).max(3600000),
  events: z.array(z.strictObject({
    offerAtMs: z.number().int().min(0).max(3600000),
    envelope: publishEventSchema,
  })).min(1).max(256),
}).superRefine((w, c) => {
  if (w.warmupMs >= w.durationMs || w.events.some((e, i) => e.offerAtMs >= w.durationMs || (i > 0 && e.offerAtMs < w.events[i - 1]!.offerAtMs)))
    c.addIssue({ code: 'custom', message: 'Invalid workload chronology' })
})
// Available only to the explicit local-disposable comparison adapter. Ordinary
// dashboard workloads retain their 256-event limit and original schema.
export const researchNetworkWorkload = networkWorkload.safeExtend({
  research: z.strictObject({ version: z.literal('bb1-network-workload-v1'), scenario: z.string(), designSha256: fingerprint,
    sourceOfferedRowsSha256: fingerprint, signingDomain: z.literal('public-test-fixture-rebound-to-private-network') }),
  events: z.array(z.strictObject({ offerAtMs: z.number().int().min(0).max(3600000), envelope: publishEventSchema,
    injection: z.enum(['INVALID_SIGNATURE','DUPLICATE','AUTHORIZED_CONFLICT','MAX_PAYLOAD','RELEASE_WITHHELD']).optional() })).min(1).max(100000),
})
export const networkSelection = z.strictObject({
  configId: id,
  workloadId: id,
  source: networkSource,
  preset: z.literal('blobbus_v1'),
  budgetLimitWei: decimal,
  allowSpend: z.boolean(),
})
export const networkStart = z.strictObject({
  selection: networkSelection,
  reviewId: z.uuid(),
  reviewSha256: fingerprint,
  reason: z.string().trim().min(1).max(500),
})
export type NetworkEnvironment = z.infer<typeof networkEnvironment>
export type NetworkSelection = z.infer<typeof networkSelection>
export type NetworkWorkload = z.infer<typeof networkWorkload>
export type NetworkStart = z.infer<typeof networkStart>
export type NetworkActor = { userId: string; session: string; canManageOtherRuns?: boolean }

export interface NetworkCapability {
  configId: string | null
  label: string
  source: NetworkSelection['source']
  state: 'CONFIGURED' | 'DISABLED'
  reasonCodes: string[]
  presets: ['blobbus_v1']
  maxBudgetWei: string | null
  allowSpend: boolean
  workloads: { workloadId: string; label: string; sha256: string }[]
}
export interface NetworkPreflight {
  reviewId: string
  reviewSha256: string
  selection: NetworkSelection
  observedAt: string
  expiresAt: string
  startAllowed: boolean
  reasonCodes: string[]
  workloadSha256: string | null
  expectedEvents: number
  durationMs: number | null
  warmupMs: number | null
  seed: string | null
  policyDigest: string | null
  chainId: string | null
  registry: string | null
  genesisHash: string | null
  activeFork: 'electra' | null
  upperEstimateWei: string | null
  enforceableCeilingWei: string | null
  possibleTransports: ('BLOB' | 'CALLDATA')[]
  provenance: 'LIVE_PREFLIGHT_NO_PUBLICATION'
}
export interface NetworkReceipt {
  transactionHash: string
  blockHash: string
  blockNumber: string
  success: boolean
  transport: 'BLOB' | 'CALLDATA'
  gasUsed: string
  effectiveGasPrice: string
  blobGasUsed: string
  blobGasPrice: string
  actualWei: string
  state: 'PROVISIONAL' | 'FINALIZED' | 'ORPHANED'
}
export interface NetworkEventObservation {
  eventId: string
  found: boolean
  verified: boolean
  available: boolean
  finalized: boolean
  included: boolean
  transactionHashes: string[]
}
export interface NetworkProgress {
  uniquePlanned?: number
  uniqueOffered?: number
  uniqueAccepted?: number
  planned: number
  offered: number
  accepted: number
  rejected: number
  unknownAdmissions: number
  included: number
  finalized: number
  verifiedAvailable: number
  censored: number
  applied: null
  finalizedWei: string
  provisionalWei: string
  upperReservedWei: string
  paidRevertedTransactions: number
  paidTransactions: number
  elapsedMs: number
}
export interface NetworkRunView {
  researchComparison?: { preset: string; profileSha256: string }
  eventObservations?: NetworkEventObservation[]
  kind: 'NETWORK_EXECUTION'
  runId: string
  actorId: string
  appId: string
  source: NetworkSelection['source']
  environment: 'DEVNET' | 'TESTNET'
  provenance: 'OBSERVED_NETWORK'
  selection: NetworkSelection
  workloadSha256: string
  releaseCommit: string
  policyDigest: string
  manifestDigest: string
  chainId: string
  registry: string
  genesisHash: string
  activeFork: 'electra'
  seed: string
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  lifecycle: 'PREPARING' | 'RUNNING' | 'STOPPING' | 'COMPLETED' | 'STOPPED' | 'FAILED'
  completeness: 'COMPLETE' | 'CENSORED' | 'UNRESOLVED'
  phase: 'ADMITTING' | 'RECONCILING' | 'FINISHED'
  needsResume: boolean
  errorCode: string | null
  progress: NetworkProgress
  receipts: NetworkReceipt[]
  eventOutcomes?: {
    nextAttemptAt?: number
    lastResult?: 'ACCEPTED' | 'DUPLICATE'
    failureCounts?: Record<string, number>
    eventId: string
    plannedAtMs: number
    admission: 'PENDING' | 'UNKNOWN' | 'ACCEPTED' | 'REJECTED'
    attempts: number
    offeredAt: string | null
    acceptedAt: string | null
    errorCode: string | null
  }[]
  limitations: string[]
  resultSha256: string | null
}
export class NetworkBenchmarkError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}
