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
