import { z } from 'zod'
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).refine(value => BigInt(value) <= 18446744073709551615n)
const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/)
export const readerRecoveryState = z.strictObject({ appId: hash, contextId: z.uuid(), revision,
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/), deploymentBlock: decimal, scannedThrough: decimal.nullable(),
  finalizedThrough: decimal.nullable(), finalizedHash: hash.nullable(), haltedReason: z.string().nullable(),
  activeOperationId: z.uuid().nullable() })
export const readerRecoveryRequest = z.strictObject({ appId: hash, action: z.enum(['RESCAN', 'RECOVER_GAP']), expectedRevision: revision,
  fromBlock: decimal, toBlock: decimal, laneId: hash.optional(), reason: z.string().trim().min(1).max(500).refine(value => !value.includes('\0')) })
  .superRefine((value, context) => {
    if (BigInt(value.toBlock) < BigInt(value.fromBlock) || BigInt(value.toBlock) - BigInt(value.fromBlock) >= 10000n ||
        (value.action === 'RECOVER_GAP') !== (value.laneId !== undefined)) context.addIssue({ code: 'custom', message: 'Invalid recovery range or lane' })
  })
export const readerRecoveryResult = z.strictObject({ fromBlock: decimal, throughBlock: decimal, publicationsObserved: decimal,
  unavailablePublications: decimal, invalidPublications: decimal, pendingRetrievals: decimal,
  laneId: hash.optional(), finalizedSequence: decimal.optional(), observedSequence: decimal.optional() })
export const readerRecoveryOperation = z.strictObject({ operationId: z.uuid(), appId: hash, actorId: z.uuid(), requestId: z.string().min(1).max(128),
  action: z.enum(['RESCAN','RECOVER_GAP']), expectedRevision: revision, fromBlock: decimal, toBlock: decimal, laneId: hash.optional(), reason: z.string(),
  status: z.enum(['PENDING','RUNNING','SUCCEEDED','FAILED']), phase: z.enum(['SCAN','VERIFY']), nextBlock: decimal,
  generation: decimal, submittedAt: z.iso.datetime(), expiresAt: z.iso.datetime(), startedAt: z.iso.datetime().optional(), finishedAt: z.iso.datetime().optional(),
  result: readerRecoveryResult.optional(), error: z.string().regex(/^[A-Z_]{1,80}$/).optional(), statusUrl: z.string() })
