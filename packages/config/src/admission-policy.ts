import { sha256Hex, type ApplicationManifest } from './index.js'
import { policySchema } from './policy-view.js'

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
