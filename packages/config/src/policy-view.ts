import { z } from 'zod'

const positive = z.number().int().positive().max(2147483647)
// B7 uses a 2000 ms guard and a 1000 ms maximum tick interval (Appendix B).
const duration = positive.min(3001)
export const policySchema = z.strictObject({
  version: positive,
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
