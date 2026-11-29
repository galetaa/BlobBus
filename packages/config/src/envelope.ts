import { z } from 'zod'
import {
  address,
  bytes32,
  signature65,
  uint64,
  uint256,
  verifyRecord,
  MAX_PAYLOAD_BYTES,
  type RawRecord,
} from '@blobbus/protocol'
import type { ApplicationManifest } from './index.js'

export const publishEventSchema = z.strictObject({
  protocolVersion: z.literal(1),
  chainId: z.string().transform(uint256),
  registry: z.string().transform(address),
  appId: z.string().transform(bytes32),
  producer: z.string().transform(address),
  streamId: z.string().transform(bytes32),
  producerEpoch: z.string().transform(uint64),
  sequence: z.string().transform(uint64),
  previousEventId: z.string().transform(bytes32),
  schemaId: z.string().transform(bytes32),
  eventType: z.number().int().min(0).max(0xffffffff),
  createdAtMs: z.string().transform(uint64),
  serviceClass: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  payload: z
    .string()
    .max(2 + 2 * MAX_PAYLOAD_BYTES)
    .regex(/^0x(?:[a-f0-9]{2})*$/)
    .transform((v) => v as `0x${string}`),
  signature: z.string().transform(signature65),
  expectedEventId: z.string().transform(bytes32).optional(),
})
export type PublishEventRequest = z.output<typeof publishEventSchema>
export async function verifyEnvelope(
  input: unknown,
  manifest: ApplicationManifest,
) {
  const { context, record, expectedEventId } = parseEnvelope(input, manifest)
  return checkExpectedEvent(
    await verifyRecord(context, record, manifest.policy),
    expectedEventId,
  )
}

export function parseEnvelope(input: unknown, manifest: ApplicationManifest) {
  const e = publishEventSchema.parse(input)
  if (
    BigInt(e.chainId) !== manifest.domain.chainId ||
    e.registry !== manifest.domain.verifyingContract ||
    e.appId !== manifest.appId
  )
    throw new Error('DOMAIN_MISMATCH')
  const record: RawRecord = {
    producer: e.producer,
    streamId: e.streamId,
    producerEpoch: BigInt(e.producerEpoch),
    sequence: BigInt(e.sequence),
    previousEventId: e.previousEventId,
    schemaId: e.schemaId,
    eventType: e.eventType,
    createdAtMs: BigInt(e.createdAtMs),
    serviceClass: e.serviceClass,
    payload: e.payload,
    signature: e.signature,
  }
  return {
    context: {
      chainId: BigInt(e.chainId),
      registry: e.registry,
      appId: e.appId,
    },
    record,
    expectedEventId: e.expectedEventId,
  }
}

export function checkExpectedEvent(
  result: Awaited<ReturnType<typeof verifyRecord>>,
  expectedEventId: string | undefined,
) {
  const digest = result.valid ? result.event.eventId : result.eventId
  if (expectedEventId !== undefined && expectedEventId !== digest)
    throw new Error('EVENT_ID_MISMATCH')
  return result
}
