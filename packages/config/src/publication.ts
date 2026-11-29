import { z } from 'zod'

export const admissionSummary = z.object({
  result: z.enum(['ACCEPTED', 'DUPLICATE']),
  acceptedAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
  policyVersion: z.number().int().positive(),
  admissionState: z.enum([
    'QUEUED',
    'RESERVED',
    'DISPATCHED',
    'SETTLED',
    'BLOCKED',
  ]),
})
export const publicationStatus = z.strictObject({
  outboxState: z.enum([
    'PENDING_SIGNATURE',
    'READY_TO_SEND',
    'ADMITTED',
    'CONFIRMED',
    'ATTENTION_REQUIRED',
  ]),
  admission: admissionSummary.strict().optional(),
})

export const consumerReceipt = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('NOT_CONFIGURED') }),
  z.strictObject({ state: z.literal('WAITING') }),
  z.strictObject({
    state: z.literal('APPLIED'),
    eventId: z.string().regex(/^0x[0-9a-f]{64}$/),
    commitId: z.uuid(),
    committedAt: z.iso.datetime(),
    sequence: z.string().regex(/^[1-9][0-9]*$/),
    jobState: z.enum(['CREATED', 'STARTED', 'COMPLETED', 'FAILED']),
    acknowledged: z.boolean(),
  }),
])
