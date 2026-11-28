import { z } from 'zod'
import {
  address,
  bytes32,
  domain,
  hashCheckpoint,
  matchesProducer,
  signature65,
  uint64,
  uint256,
} from '@blobbus/protocol'
import type { ApplicationManifest } from './index.js'
const hash = z.string().transform(bytes32)
const u64 = z.string().transform(uint64)
export const checkpointFields = z.strictObject({
  protocolVersion: z.literal(1),
  chainId: z.string().transform(uint256),
  registry: z.string().transform(address),
  appId: hash,
  streamId: hash,
  producer: z.string().transform(address),
  producerEpoch: u64,
  lastSequence: u64,
  lastEventId: hash,
  issuedAtMs: u64,
})
export const signedCheckpoint = checkpointFields.extend({
  signature: z.string().transform(signature65),
  expectedCheckpointId: hash.optional(),
})
export type SignedCheckpoint = z.infer<typeof signedCheckpoint>
export function checkpointIdentity(cp: z.infer<typeof checkpointFields>) {
  if ((cp.lastSequence === '0') !== (BigInt(cp.lastEventId) === 0n))
    throw new Error('INVALID_CHECKPOINT_BOUND')
  return hashCheckpoint(domain(cp.chainId, cp.registry), checkpointMessage(cp))
}
export function checkpointMessage(cp: z.infer<typeof checkpointFields>) {
  return {
    appId: cp.appId,
    producer: cp.producer,
    streamId: cp.streamId,
    producerEpoch: BigInt(cp.producerEpoch),
    lastSequence: BigInt(cp.lastSequence),
    lastEventId: cp.lastEventId,
    issuedAtMs: BigInt(cp.issuedAtMs),
  }
}
export async function verifyCheckpoint(
  cp: SignedCheckpoint,
  manifest: ApplicationManifest,
) {
  if (
    cp.chainId !== String(manifest.domain.chainId) ||
    cp.registry !== manifest.domain.verifyingContract ||
    cp.appId !== manifest.appId
  )
    throw new Error('DOMAIN_MISMATCH')
  const id = checkpointIdentity(cp)
  if (cp.expectedCheckpointId && cp.expectedCheckpointId !== id)
    throw new Error('EXPECTED_CHECKPOINT_ID_MISMATCH')
  if (!(await matchesProducer(id, cp.signature, cp.producer)))
    throw new Error('INVALID_SIGNATURE')
  if (!manifest.authorizesLane(cp.producer, cp.producerEpoch, cp.streamId))
    throw new Error('UNAUTHORIZED_PRODUCER')
  return id
}
export const checkpointReceipt = z.strictObject({
  checkpointId: z.string().regex(/^0x[0-9a-f]{64}$/),
  result: z.enum(['ACCEPTED', 'DUPLICATE']),
  relayOperationId: z.uuid(),
  statusUrl: z.string(),
  requestId: z.string().min(1).max(128),
})
