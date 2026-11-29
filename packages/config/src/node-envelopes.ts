import { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import { MAX_RECORDS } from '@blobbus/protocol'
import { checkExpectedEvent, parseEnvelope } from './envelope.js'
import type { ApplicationManifest } from './index.js'

export async function verifyEnvelopes(
  inputs: readonly unknown[],
  manifest: ApplicationManifest,
  pool: RecordVerificationPool,
) {
  if (!inputs.length || inputs.length > MAX_RECORDS)
    throw new RangeError('INVALID_RECORD_COUNT')
  const entries = inputs.map((input) => parseEnvelope(input, manifest))
  const checked = await RecordVerificationPool.verify(
    pool,
    entries[0]!.context,
    entries.map((entry) => entry.record),
    manifest.policy,
  )
  return checked.map((result, i) =>
    checkExpectedEvent(result, entries[i]!.expectedEventId),
  )
}
