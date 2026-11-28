import { z } from 'zod'

const positive = z.number().int().positive().max(2147483647)
// B7 uses a 2000 ms guard and a 1000 ms maximum tick interval (Appendix B).
const duration = positive.min(3001)
const uint256Max = (2n ** 256n - 1n).toString()
const wei = z
  .string()
  .max(78)
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine(
    (v) =>
      v.length < uint256Max.length ||
      (v.length === uint256Max.length && v <= uint256Max),
  )
export const senderLimits = z
  .strictObject({
    totalBudgetWei: wei,
    maxFeePerGas: wei,
    maxPriorityFeePerGas: wei,
    maxFeePerBlobGas: wei,
    maxGasLimit: wei,
  })
  .refine(
    (v) =>
      v.maxPriorityFeePerGas.length < v.maxFeePerGas.length ||
      (v.maxPriorityFeePerGas.length === v.maxFeePerGas.length &&
        v.maxPriorityFeePerGas <= v.maxFeePerGas),
  )
export type SenderLimits = z.infer<typeof senderLimits>
const budgetAmounts = z.strictObject({
  reservedWei: wei,
  finalizedWei: wei,
  remainingWei: wei,
  overcommitted: z.boolean(),
})
export const budgetPreview = budgetAmounts.extend({
  payer: z.string().regex(/^0x[0-9a-f]{40}$/),
  limits: senderLimits,
  ledgerRevision: z.string().regex(/^[1-9][0-9]*$/),
})
export const senderBudgetView = budgetPreview
  .extend({
    appId: z.string().regex(/^0x[0-9a-f]{64}$/),
    version: positive,
    deployment: senderLimits,
  })
  .nullable()
export const senderBudgetResponse = z.strictObject({
  appId: z.string().regex(/^0x[0-9a-f]{64}$/),
  budget: senderBudgetView,
})
export const policySchema = z.strictObject({
  version: positive,
  money: senderLimits.optional(),
  scheduler: z
    .strictObject({
      algorithm: z.enum(['EDF_DRR', 'blobbus_v1']),
      weights: z
        .record(
          z.string().regex(/^0x[0-9a-f]{40}$/),
          z.number().int().min(1).max(100),
        )
        .default({}),
    })
    .optional(),
  globalCap: positive,
  producerCap: positive,
  urgentMs: duration,
  standardMs: duration,
  bulkMs: duration,
  producerRate: positive,
  producerBurst: positive,
  globalRate: positive,
  globalBurst: positive,
})

export const activePolicyView = z
  .strictObject({
    appId: z.string().regex(/^0x[0-9a-f]{64}$/),
    version: positive,
    baseVersion: positive.nullable(),
    revision: z.string().regex(/^[1-9][0-9]{0,18}$/),
    state: z.literal('ACTIVE'),
    document: policySchema,
    configDigest: z.string().regex(/^[a-f0-9]{64}$/),
    activatedAt: z.iso.datetime().optional(),
    activatedBy: z.uuid().nullable(),
    reason: z.string().min(1).max(500).optional(),
  })
  .refine((x) => x.version === x.document.version)

export const policyAction = z.enum(['create', 'edit', 'validate', 'activate'])
export type PolicyAction = z.infer<typeof policyAction>
const reason = z
  .string()
  .refine(
    (v) =>
      v.trim().length > 0 &&
      [...v].length <= 500 &&
      !v.includes('\0') &&
      !/[\uD800-\uDFFF]/u.test(v),
  )
const policyRevision = z.string().regex(/^[1-9][0-9]{0,18}$/)
const selection = z.strictObject({
  appId: activePolicyView.shape.appId,
  reason,
  expectedRevision: policyRevision,
})
const simulationWindow = z
  .strictObject({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
  })
  .refine((w) => Date.parse(w.from) < Date.parse(w.to))
const changes = policySchema.omit({ version: true }).partial()
export const policyRequests = {
  create: selection.extend({ baseVersion: positive, changes }),
  edit: selection.extend({
    changes: changes.refine((v) => Object.keys(v).length > 0),
  }),
  validate: selection.extend({ simulationWindow: simulationWindow.optional() }),
  activate: selection.extend({ expectedActiveVersion: positive }),
}
export const policyPreview = z.strictObject({
  budget: budgetPreview.optional(),
  simulationWindow: simulationWindow.optional(),
  backlogEvents: z.number().int().nonnegative(),
  selectedEvents: z.number().int().nonnegative(),
  producersAboveCap: z.number().int().nonnegative(),
  globalCapExceeded: z.boolean(),
  changedFields: z.array(z.string()),
  source: z.literal('QUEUE_SNAPSHOT'),
})
export const policyView = z
  .strictObject({
    ...activePolicyView.shape,
    state: z.enum(['DRAFT', 'VALIDATED', 'ACTIVE', 'RETIRED']),
    validationReport: policyPreview.optional(),
  })
  .refine((x) => x.version === x.document.version)
export const policyOperation = z.strictObject({
  operationId: z.uuid(),
  action: policyAction,
  actorId: z.uuid(),
  version: positive,
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']),
  statusUrl: z.string(),
  submittedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  revision: policyRevision.optional(),
  error: z.string().optional(),
})
export const policyHistoryPage = z.strictObject({
  items: z.array(policyView).max(500),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
  totalMatched: z.string(),
  snapshot: z.strictObject({
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  }),
})

export const flushRequest = selection
export const runtimeAction = z.enum(['pause', 'resume'])
export const runtimeTarget = z.enum(['intake', 'dispatch', 'both'])
export const runtimeRequest = selection.extend({ target: runtimeTarget })
export const runtimeView = z.strictObject({
  appId: activePolicyView.shape.appId,
  revision: policyRevision,
  dispatchPaused: z.boolean(),
  intakePaused: z.boolean(),
})
export const runtimeDetails = runtimeView.extend({
  chainId: wei,
  registry: z.string().regex(/^0x[0-9a-f]{40}$/),
  queueSize: z.number().int().nonnegative(),
  signedAttempts: wei,
  unknownAttempts: wei,
  halt: z
    .enum([
      'FINALIZED_HISTORY_CONFLICT',
      'UNEXPECTED_NONCE_CONSUMED',
      'RECONCILE_REQUIRED',
    ])
    .nullable(),
})
export const runtimeFailure = z.enum([
  'RUNTIME_CHANGED',
  'FINALIZED_HISTORY_CONFLICT',
  'UNEXPECTED_NONCE_CONSUMED',
  'RECONCILE_REQUIRED',
  'NONCE_RECONCILIATION_REQUIRED',
  'SENDER_CONFIGURATION_MISMATCH',
  'DEPLOYMENT_MISMATCH',
  'DOMAIN_MISMATCH',
  'RESUME_CHECK_FAILED',
])
const runtimeReceipt = z.strictObject({
  reason,
  operationId: z.uuid(),
  actorId: z.uuid(),
  appId: activePolicyView.shape.appId,
  action: runtimeAction,
  target: runtimeTarget,
  expectedRevision: policyRevision,
  statusUrl: z.string(),
  submittedAt: z.iso.datetime(),
  requestId: z.string(),
})
export const runtimeOperation = z.discriminatedUnion('status', [
  runtimeReceipt.extend({ status: z.literal('PENDING') }),
  runtimeReceipt.extend({
    status: z.literal('SUCCEEDED'),
    finishedAt: z.iso.datetime(),
    result: runtimeDetails,
  }),
  runtimeReceipt.extend({
    status: z.literal('FAILED'),
    finishedAt: z.iso.datetime(),
    error: runtimeFailure,
  }),
])
const transportBlockReason = z.enum([
  'ESTIMATE_UNAVAILABLE',
  'GAS_CAP',
  'FEE_CAP',
  'BUDGET_EXHAUSTED',
  'INSUFFICIENT_BALANCE',
])
export const flushBlockReason = z.enum([
  ...transportBlockReason.options,
  'NO_FEASIBLE_TRANSPORT',
  'STALE_QUOTE',
  'STALE_PLAN',
  'RUNTIME_CHANGED',
  'POLICY_CHANGED',
  'DISPATCH_PAUSED',
  'UNEXPECTED_NONCE_CONSUMED',
  'FINALIZED_HISTORY_CONFLICT',
  'PREFIX_BLOCKED',
  'SENDER_BUSY',
  'NONCE_RECONCILIATION_REQUIRED',
  'STALE_SCHEDULER_STATE',
  'DEPLOYMENT_MISMATCH',
  'CONSENSUS_UNAVAILABLE',
  'SOURCE_RESPONSE_EMPTY',
  'SOURCE_RESPONSE_TOO_LARGE',
  'FEE_HISTORY_MISMATCH',
  'DOMAIN_MISMATCH',
  'SOURCE_UNAVAILABLE',
  'SCAN_BUDGET_EXHAUSTED',
  'BOTH_TRANSPORTS_INFEASIBLE',
  'ACCOUNT_HALTED',
])
export const flushResult = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('NO_ELIGIBLE_EVENTS') }),
  z.strictObject({ state: z.literal('PREPARED'), familyId: z.uuid() }),
  z.strictObject({
    state: z.literal('BLOCKED'),
    reason: flushBlockReason,
    calldata: transportBlockReason.optional(),
    blob: transportBlockReason.optional(),
  }),
])
const flushReceipt = z.strictObject({
  action: z.literal('flush'),
  operationId: z.uuid(),
  actorId: z.uuid(),
  appId: activePolicyView.shape.appId,
  revision: policyRevision,
  submittedAt: z.iso.datetime(),
  statusUrl: z.string(),
})
export const flushOperation = z.discriminatedUnion('status', [
  flushReceipt.extend({ status: z.literal('PENDING') }),
  flushReceipt.extend({
    status: z.literal('SUCCEEDED'),
    finishedAt: z.iso.datetime(),
    result: flushResult,
  }),
])

const txHash = z.string().regex(/^0x[0-9a-f]{64}$/)
const attemptState = z.enum([
  'PREPARED',
  'SIGNED',
  'SUBMITTING',
  'SUBMITTED',
  'UNKNOWN',
  'INCLUDED',
  'REVERTED',
  'FINALIZED',
  'REPLACED',
  'CANCELLED',
])
export const attemptSummary = z.strictObject({
  attemptId: z.uuid(),
  familyId: z.uuid(),
  payer: z.string().regex(/^0x[0-9a-f]{40}$/),
  nonce: wei,
  generation: z.number().int().nonnegative(),
  state: attemptState,
  txHash: txHash.nullable(),
  revision: policyRevision,
  transport: z.enum(['BLOB', 'CALLDATA']),
})
export const recoveryAttempts = z.strictObject({
  appId: activePolicyView.shape.appId,
  items: z.array(attemptSummary).max(50),
  hasMore: z.boolean(),
})
export const attemptView = attemptSummary.extend({
  appId: activePolicyView.shape.appId,
  chainId: wei,
  registry: runtimeDetails.shape.registry,
  reasonCodes: z.array(
    z.enum([
      'AWAITING_CANONICAL_RECEIPT',
      'OUTCOME_UNKNOWN',
      'UNEXPECTED_NONCE_CONSUMED',
      'FINALIZED_HISTORY_CONFLICT',
      'ACCOUNT_HALTED',
    ]),
  ),
  resolution: z.enum([
    'OPEN',
    'MINED_SUCCESS',
    'MINED_REVERT',
    'FINAL_SUCCESS',
    'FINAL_REVERT',
    'CANCELLED',
  ]),
  batchId: z.uuid().nullable(),
  lastOperationId: z.uuid().nullable(),
  nextNonce: wei,
  gasLimit: wei,
  maxFeePerGas: wei,
  maxPriorityFeePerGas: wei,
  maxFeePerBlobGas: wei,
  hashes: z.array(
    z.strictObject({ generation: z.number().int().nonnegative(), txHash }),
  ),
  reservedWei: wei,
  finalizedWei: wei,
  receipt: z
    .strictObject({
      blockHash: txHash,
      blockNumber: wei,
      success: z.boolean(),
      finalized: z.boolean(),
      actualWei: wei,
    })
    .nullable(),
})
const reconciliationReceipt = runtimeReceipt
  .omit({ target: true, action: true })
  .extend({
    action: z.literal('reconcile'),
    attemptId: z.uuid(),
  })
export const reconcileFailure = z.enum([
  'FINALIZED_HISTORY_CONFLICT',
  'DEPLOYMENT_MISMATCH',
  'DOMAIN_MISMATCH',
  'SENDER_CONFIGURATION_MISMATCH',
  'SOURCE_UNAVAILABLE',
  'RPC_CONTRADICTION',
  'RECEIPT_UNAVAILABLE',
  'FINALITY_SOURCE_MISMATCH',
  'HEAD_CHANGED',
])
export const reconcileOperation = z.discriminatedUnion('status', [
  reconciliationReceipt.extend({ status: z.literal('PENDING') }),
  reconciliationReceipt.extend({
    status: z.literal('FAILED'),
    finishedAt: z.iso.datetime(),
    error: reconcileFailure,
  }),
  reconciliationReceipt.extend({
    status: z.literal('SUCCEEDED'),
    finishedAt: z.iso.datetime(),
    result: z.strictObject({
      state: attemptState,
      familyState: z.enum([
        ...attemptState.options,
        'MINED_SUCCESS',
        'MINED_REVERT',
        'FINAL_SUCCESS',
        'FINAL_REVERT',
        'UNEXPECTED_NONCE_CONSUMED',
      ]),
      txHash,
      revision: policyRevision,
    }),
  }),
])

export const publisherBatchMembers = z
  .array(
    z.strictObject({
      recordIndex: z.number().int().min(0).max(255),
      recordResult: z
        .enum([
          'VALID',
          'INVALID_SIGNATURE',
          'UNAUTHORIZED_PRODUCER',
          'INVALID_FIELDS',
          'PAYLOAD_TOO_LARGE',
          'INVALID_SCHEMA',
        ])
        .optional(),
      eventId: txHash,
      laneId: txHash,
      sequence: wei,
      serviceClass: z.number().int().min(0).max(255),
      selectionClass: z.enum(['FIFO', 'EDF', 'DRR']),
      attributionBytes: positive,
      marginalBytes: positive,
    }),
  )
  .min(1)
  .max(256)
export const publisherBatch = z
  .strictObject({
    appId: activePolicyView.shape.appId,
    batchId: z.uuid(),
    batchHash: txHash,
    transport: attemptSummary.shape.transport,
    byteLength: z.number().int().min(1).max(126972),
    messageCount: z.number().int().min(1).max(256),
    policyVersion: positive,
    createdAt: z.iso.datetime(),
    verificationSource: z.literal('PUBLISHER_RETAINED_BATCH'),
    availability: z.enum(['AVAILABLE', 'CORRUPT']),
    verificationPending: z.boolean(),
    batchStatus: z
      .enum(['VALID', 'PARTIALLY_VALID', 'STRUCTURE_INVALID'])
      .optional(),
    members: publisherBatchMembers,
  })
  .refine(
    (b) =>
      b.messageCount === b.members.length &&
      b.members.every((m, index) => m.recordIndex === index),
  )
  .refine((batch) => {
    const unchecked = batch.members.every((m) => m.recordResult === undefined)
    if (batch.verificationPending)
      return (
        batch.availability === 'CORRUPT' &&
        batch.batchStatus === undefined &&
        unchecked
      )
    if (batch.availability !== 'AVAILABLE' || !batch.batchStatus) return false
    if (batch.batchStatus === 'STRUCTURE_INVALID') return unchecked
    return (
      batch.members.every((m) => m.recordResult !== undefined) &&
      (batch.batchStatus === 'VALID') ===
        batch.members.every((m) => m.recordResult === 'VALID')
    )
  })
