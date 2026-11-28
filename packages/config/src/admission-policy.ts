import { sha256Hex, type ApplicationManifest } from './index.js'
import { z } from 'zod'

const positive = z.number().int().positive().max(2147483647)
// B7 uses a 2000 ms guard and a 1000 ms maximum tick interval (Appendix B).
const duration = positive.min(3001)
const policySchema = z.strictObject({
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
export const defaultPolicy = Object.freeze({
  version: 1,
  globalCap: 100000,
  producerCap: 5000,
  urgentMs: 15000,
  standardMs: 60000,
  bulkMs: 300000,
  producerRate: 8192,
  producerBurst: 32768,
  globalRate: 16384,
  globalBurst: 126972,
})
export function admissionPolicy(manifest: ApplicationManifest, input: unknown) {
  const policy = Object.freeze(policySchema.parse(input))
  const digest = sha256Hex(
    Buffer.from(JSON.stringify([manifest.digest, policy])),
  )
  return Object.freeze({ policy, digest })
}
export type AdmissionPolicy = ReturnType<typeof admissionPolicy>
