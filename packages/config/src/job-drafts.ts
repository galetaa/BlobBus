import { z } from 'zod'
import { uint64 } from '@blobbus/protocol'
const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const addr = z.string().regex(/^0x[0-9a-f]{40}$/)
const decimal = z
  .string()
  .max(20)
  .refine((v) => {
    try {
      uint64(v)
      return true
    } catch {
      return false
    }
  })
const identifier = z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/)
const unicode = (max: number) =>
  z
    .string()
    .refine(
      (v) =>
        Buffer.from(v, 'utf8').toString('utf8') === v &&
        !v.includes('\0') &&
        [...v].length >= 1 &&
        [...v].length <= max,
    )
const cls = z.union([z.literal(1), z.literal(2), z.literal(3)])
export const fields = z.strictObject({
  appId: hash,
  producer: addr,
  producerEpoch: decimal,
  streamId: hash,
  jobId: identifier,
  title: unicode(120),
  executorId: identifier,
  taskDigest: hash,
  requestedUnits: decimal.refine((v) => v !== '0'),
  serviceClass: cls,
})
export const revision = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .refine((v) => v.length < 10 || (v.length === 10 && v <= '2147483647'))
export const reason = unicode(500)
export const patch = z.strictObject({
  expectedRevision: revision,
  reason,
  changes: fields
    .omit({ appId: true })
    .partial()
    .refine((v) => Object.keys(v).length > 0),
})
export const confirm = z.strictObject({ expectedRevision: revision, reason })
export const actorSchema = z.object({
  id: z.uuid(),
  authRevision: z.number().int().positive(),
  role: z.enum(['owner', 'operator', 'viewer', 'benchmark_runner']),
  appIds: z.array(hash),
  scopes: z.array(z.string()),
  jobGrants: z
    .array(
      z.strictObject({
        appId: hash,
        producer: addr,
        producerEpoch: decimal,
        streamIds: z.array(hash).min(1).max(100),
        serviceClasses: z.array(cls).min(1).max(3),
      }),
    )
    .max(100),
})
export type JobActor = z.infer<typeof actorSchema>
export type DraftFields = z.infer<typeof fields>
export const draftView = fields.extend({
  draftId: z.uuid(),
  state: z.enum(['DRAFT', 'PUBLISHED']),
  revision,
  createdBy: z.uuid(),
  updatedBy: z.uuid(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  publishedEventId: hash.nullable(),
  publishedAt: z.iso.datetime().nullable(),
})
export type DraftView = z.infer<typeof draftView>
