import { hexToBytes, zeroAddress, zeroHash } from 'viem'
import {
  encodedBatchSize,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
  MAX_PAYLOAD_BYTES,
  reencodeDecodedBatch,
  type BatchContext,
  type RawRecord,
} from './batch.js'
import {
  deriveLaneId,
  hashEvent,
  matchesProducer,
  type EventFields,
} from './identity.js'
import {
  address,
  bytes32,
  domain,
  hashPayload,
  uint256,
  type Bytes32,
  type Domain,
} from './values.js'

export interface RecordPolicy {
  authorizesProducer(fields: EventFields, domain: Domain): boolean
  acceptsSchema(fields: EventFields, payload: Uint8Array): boolean
}

type InvalidReason =
  | 'INVALID_SIGNATURE'
  | 'UNAUTHORIZED_PRODUCER'
  | 'INVALID_FIELDS'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_SCHEMA'
const emptyAddress = address(zeroAddress)
const emptyHash = bytes32(zeroHash)
const verified = Symbol('verified BB-1 record')
export interface VerifiedRecord {
  readonly [verified]: true
  readonly record: RawRecord
  readonly context: BatchContext
  readonly eventId: Bytes32
  readonly laneId: Bytes32
}
const verifiedRecords = new WeakSet<VerifiedRecord>()
export type RecordResult =
  | { readonly valid: true; readonly event: VerifiedRecord }
  | {
      readonly valid: false
      readonly reason: InvalidReason
      readonly authenticAuthorized: boolean
      readonly eventId: Bytes32
      readonly laneId: Bytes32
    }

// The input record has passed structural decoding. Authenticity is established
// before business validation so a signed equivocation survives schema rejection.
export async function verifyRecord(
  context: BatchContext,
  raw: RawRecord,
  policy: RecordPolicy,
): Promise<RecordResult> {
  const check = prepareRecord(context, raw)
  return finishRecord(
    check,
    policy,
    await matchesProducer(
      check.eventId,
      check.record.signature,
      check.fields.producer,
    ),
  )
}

// Internal to the two verification implementations. Neither preparation nor
// finalization is exported from the protocol package's public entry points.
export function prepareRecord(context: BatchContext, raw: RawRecord) {
  const record = Object.freeze({ ...raw })
  const snapshot = Object.freeze({
    chainId: context.chainId,
    registry: context.registry,
    appId: context.appId,
  })
  const signingDomain = domain(
    uint256(snapshot.chainId.toString()),
    address(snapshot.registry.toLowerCase()),
  )
  const payload = hexToBytes(record.payload)
  const fields = Object.freeze({
    appId: bytes32(snapshot.appId),
    producer: address(record.producer.toLowerCase()),
    streamId: bytes32(record.streamId),
    producerEpoch: record.producerEpoch,
    sequence: record.sequence,
    previousEventId: bytes32(record.previousEventId),
    schemaId: bytes32(record.schemaId),
    eventType: record.eventType,
    createdAtMs: record.createdAtMs,
    serviceClass: record.serviceClass,
    payloadHash: hashPayload(payload),
  })
  const eventId = hashEvent(signingDomain, fields)
  const laneId = deriveLaneId(signingDomain, fields)
  return { record, snapshot, signingDomain, payload, fields, eventId, laneId }
}

export function finishRecord(
  prepared: ReturnType<typeof prepareRecord>,
  policy: RecordPolicy,
  signatureMatches: boolean,
): RecordResult {
  const { record, snapshot, signingDomain, payload, fields, eventId, laneId } =
    prepared
  function reject(
    reason: InvalidReason,
    authenticAuthorized: boolean,
  ): RecordResult {
    return { valid: false, reason, authenticAuthorized, eventId, laneId }
  }
  if (!signatureMatches) return reject('INVALID_SIGNATURE', false)
  if (!policy.authorizesProducer(fields, signingDomain))
    return reject('UNAUTHORIZED_PRODUCER', false)
  if (
    fields.producer === emptyAddress ||
    fields.appId === emptyHash ||
    fields.streamId === emptyHash ||
    fields.schemaId === emptyHash ||
    fields.sequence < 1n ||
    (fields.sequence === 1n) !== (fields.previousEventId === emptyHash) ||
    fields.serviceClass < 1 ||
    fields.serviceClass > 3
  )
    return reject('INVALID_FIELDS', true)
  if (payload.length > MAX_PAYLOAD_BYTES)
    return reject('PAYLOAD_TOO_LARGE', true)
  if (!policy.acceptsSchema(fields, payload))
    return reject('INVALID_SCHEMA', true)
  const event = Object.freeze({
    [verified]: true as const,
    record,
    context: snapshot,
    eventId,
    laneId,
  })
  verifiedRecords.add(event)
  return { valid: true, event }
}

export function encodeBatch(
  context: BatchContext,
  events: readonly VerifiedRecord[],
): Uint8Array {
  if (events.length < 1 || events.length > MAX_RECORDS)
    throw new RangeError('Invalid record count')
  const lengths: number[] = []
  for (const event of events) {
    if (
      !verifiedRecords.has(event) ||
      event.context.chainId !== context.chainId ||
      event.context.registry.toLowerCase() !== context.registry.toLowerCase() ||
      event.context.appId !== context.appId
    ) {
      throw new RangeError('Verified record does not match batch context')
    }
    lengths.push((event.record.payload.length - 2) / 2)
  }
  const expected = encodedBatchSize(lengths)
  if (expected > MAX_BATCH_BYTES) throw new RangeError('Batch exceeds byte cap')
  const encoded = reencodeDecodedBatch({
    ...context,
    records: events.map((event) => event.record),
  })
  if (expected !== encoded.length) throw new RangeError('Encoded size mismatch')
  return encoded
}
