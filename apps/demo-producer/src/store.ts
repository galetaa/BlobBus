import { randomUUID } from 'node:crypto'
import { type DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { bytesToHex, hexToBytes, zeroHash, type Hex } from 'viem'
import {
  address,
  bytes32,
  deriveLaneId,
  domain,
  hashEvent,
  hashPayload,
  matchesProducer,
  signature65,
  sequenceSort,
  uint64,
  uint256,
  type Address,
  type Bytes32,
  type EventFields,
} from '@blobbus/protocol'
import {
  publishEventSchema,
  sha256Hex,
  type ApplicationManifest,
} from '@blobbus/config'
import { transaction } from './database.js'

const commandSchema = z.strictObject({
  commandKey: z.uuid(),
  producer: z.string().transform(address),
  producerEpoch: z.string().transform(uint64),
  streamId: z.string().transform(bytes32),
  serviceClass: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  eventType: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  payload: z.unknown(),
})
export interface ProducerLimits {
  pendingSignatureLimit: number
  requestedUnitsLimit: bigint
}
const states = ['CREATED', 'STARTED', 'COMPLETED', 'FAILED'] as const
const digestBlob = (blob: unknown) =>
  bytes32(bytesToHex(z.instanceof(Uint8Array).parse(blob)))
const encoder = new TextEncoder()

function flatPayload(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(value))
  )
    throw new Error('INVALID_PAYLOAD')
  const entries = Object.entries(value)
  if (
    entries.length > 16 ||
    entries.some(
      ([key, v]) => key.length > 64 || typeof v !== 'string' || v.length > 8192,
    )
  )
    throw new Error('INVALID_PAYLOAD')
  // Accepted demo schemas use flat string properties. One stable order also
  // identifies a retried business command regardless of incoming JSON key order.
  return Object.fromEntries(
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ) as Record<string, string>
}

export class ProducerStore {
  constructor(
    readonly db: DatabaseSync,
    readonly manifest: ApplicationManifest,
    readonly limits: ProducerLimits,
  ) {
    if (
      !Number.isSafeInteger(limits.pendingSignatureLimit) ||
      limits.pendingSignatureLimit < 1 ||
      limits.requestedUnitsLimit < 1n ||
      limits.requestedUnitsLimit >= 1n << 64n
    )
      throw new RangeError('Invalid producer limits')
  }
  append(
    input: unknown,
    now: () => bigint = () => BigInt(Date.now()),
  ): Bytes32 {
    return transaction(this.db, () => this.appendInTransaction(input, now))
  }

  // Draft publication calls this within the same SQLite transaction as its
  // revision check, reservation handoff, draft freeze and command receipt.
  appendInTransaction(
    input: unknown,
    now: () => bigint,
    reservedDraftId?: string,
  ): Bytes32 {
    const { db, manifest, limits } = this
    if (!db.isTransaction)
      throw new Error('Producer write requires transaction')
    const cmd = commandSchema.parse(input)
    const business = flatPayload(cmd.payload)
    const payload = encoder.encode(JSON.stringify(business))
    const context = manifest.domain
    const epoch = BigInt(cmd.producerEpoch)
    const lane = {
      appId: manifest.appId,
      streamId: cmd.streamId,
      producer: cmd.producer,
      producerEpoch: epoch,
    }
    const laneId = hexToBytes(deriveLaneId(context, lane))
    const app = hexToBytes(manifest.appId)
    const schemaId = manifest.schemaId(cmd.eventType)
    const requestHash = sha256Hex(
      encoder.encode(
        JSON.stringify([
          context.chainId.toString(),
          context.verifyingContract,
          manifest.appId,
          cmd.producer,
          cmd.producerEpoch,
          cmd.streamId,
          cmd.serviceClass,
          cmd.eventType,
          schemaId,
          business,
          reservedDraftId ?? null,
        ]),
      ),
    )
    const head = db
      .prepare(
        'SELECT last_sequence,last_event_id FROM producer_lanes WHERE lane_id=?',
      )
      .get(laneId)
    const existing = db
      .prepare(
        'SELECT request_hash,event_id FROM producer_commands WHERE command_key=?',
      )
      .get(cmd.commandKey)
    const fields: EventFields = {
      ...lane,
      schemaId,
      eventType: cmd.eventType,
      serviceClass: cmd.serviceClass,
      sequence: head ? BigInt(uint64(head.last_sequence)) + 1n : 1n,
      previousEventId: head
        ? digestBlob(head.last_event_id)
        : bytes32(zeroHash),
      createdAtMs: 0n,
      payloadHash: hashPayload(payload),
    }
    if (!manifest.policy.authorizesProducer(fields, context))
      throw new Error('MANIFEST_LANE_NOT_ALLOWED')
    if (existing) {
      if (existing.request_hash !== requestHash)
        throw new Error('IDEMPOTENCY_CONFLICT')
      return digestBlob(existing.event_id)
    }
    if (!manifest.policy.acceptsSchema(fields, payload))
      throw new Error('INVALID_PAYLOAD')
    const { jobId, executorId } = business
    if (!jobId || !executorId) throw new Error('Invalid demo event schema')
    if (
      cmd.eventType === 1 &&
      BigInt(uint64(business.requestedUnits)) > limits.requestedUnitsLimit
    )
      throw new Error('UNITS_QUOTA_EXCEEDED')
    const pending = db
      .prepare(
        "SELECT count(*) AS n FROM outbox WHERE state='PENDING_SIGNATURE'",
      )
      .get()
    if (Number(pending?.n) >= limits.pendingSignatureLimit)
      throw new Error('OUTBOX_QUOTA_EXCEEDED')
    const sequence = uint64(fields.sequence.toString())
    const created = uint64(now().toString())
    const eventId = hashEvent(context, {
      ...fields,
      createdAtMs: BigInt(created),
    })
    const id = hexToBytes(eventId)
    const job = db
      .prepare(
        'SELECT state,lane_id,executor_id FROM business_entities WHERE app_id=? AND job_id=?',
      )
      .get(app, jobId)
    if (cmd.eventType === 1 && job) throw new Error('JOB_ID_EXISTS')
    if (
      cmd.eventType !== 1 &&
      (!job ||
        job.state !== (cmd.eventType === 2 ? 'CREATED' : 'STARTED') ||
        job.executor_id !== executorId ||
        !Buffer.from(laneId).equals(
          z.instanceof(Uint8Array).parse(job.lane_id),
        ))
    )
      throw new Error('INVALID_JOB_TRANSITION')

    db.prepare(
      `INSERT INTO producer_lanes VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(lane_id) DO UPDATE SET last_sequence=excluded.last_sequence,last_event_id=excluded.last_event_id`,
    ).run(
      laneId,
      String(context.chainId),
      hexToBytes(context.verifyingContract),
      app,
      hexToBytes(cmd.producer),
      cmd.producerEpoch,
      hexToBytes(cmd.streamId),
      sequence,
      id,
    )
    db.prepare(
      `INSERT INTO outbox(event_id,lane_id,sequence,sequence_sort,previous_event_id,schema_id,event_type,created_at_ms,
      service_class,payload,payload_hash,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,'PENDING_SIGNATURE')`,
    ).run(
      id,
      laneId,
      sequence,
      sequenceSort(sequence),
      hexToBytes(fields.previousEventId),
      hexToBytes(schemaId),
      cmd.eventType,
      created,
      cmd.serviceClass,
      payload,
      hexToBytes(fields.payloadHash),
    )
    const state = states[cmd.eventType - 1]!
    if (cmd.eventType === 1) {
      const businessId = randomUUID()
      db.prepare('INSERT INTO business_entities VALUES(?,?,?,?,?,?,?)').run(
        businessId,
        app,
        jobId,
        executorId,
        laneId,
        state,
        id,
      )
      if (reservedDraftId === undefined) {
        if (
          db
            .prepare(
              'SELECT 1 FROM job_identity_reservations WHERE app_id=? AND job_id=?',
            )
            .get(app, jobId)
        )
          throw new Error('JOB_ID_EXISTS')
        db.prepare(
          'INSERT INTO job_identity_reservations VALUES(?,?,NULL,?)',
        ).run(app, jobId, businessId)
      } else {
        const updated = db
          .prepare(
            'UPDATE job_identity_reservations SET draft_id=NULL,business_id=? WHERE app_id=? AND job_id=? AND draft_id=?',
          )
          .run(businessId, app, jobId, reservedDraftId)
        if (updated.changes !== 1) throw new Error('JOB_RESERVATION_MISMATCH')
      }
    } else {
      db.prepare(
        'UPDATE business_entities SET state=?,last_event_id=? WHERE app_id=? AND job_id=?',
      ).run(state, id, app, jobId)
    }
    db.prepare('INSERT INTO producer_commands VALUES(?,?,?)').run(
      cmd.commandKey,
      requestHash,
      id,
    )
    return eventId
  }

  signedEnvelope(event: Bytes32) {
    const row = this.db
      .prepare(
        `SELECT o.*,l.chain_id,l.registry,l.app_id,l.producer,l.epoch,l.stream_id FROM outbox o
      JOIN producer_lanes l USING(lane_id) WHERE o.event_id=? AND signature IS NOT NULL`,
      )
      .get(hexToBytes(event))
    if (!row) throw new Error('SIGNED_EVENT_UNAVAILABLE')
    const hex = (v: unknown) => bytesToHex(z.instanceof(Uint8Array).parse(v))
    return publishEventSchema.parse({
      protocolVersion: 1,
      chainId: row.chain_id,
      registry: hex(row.registry),
      appId: hex(row.app_id),
      streamId: hex(row.stream_id),
      producer: hex(row.producer),
      producerEpoch: row.epoch,
      sequence: row.sequence,
      previousEventId: hex(row.previous_event_id),
      schemaId: hex(row.schema_id),
      eventType: row.event_type,
      createdAtMs: row.created_at_ms,
      serviceClass: row.service_class,
      payload: hex(row.payload),
      signature: hex(row.signature),
      expectedEventId: event,
    })
  }

  async signPending(
    producer: Address,
    sign: (digest: Bytes32) => Promise<Hex>,
  ): Promise<Bytes32 | null> {
    const row = this.db
      .prepare(
        `SELECT o.*, l.chain_id,l.registry,l.app_id,l.producer,l.epoch,l.stream_id FROM outbox o
      JOIN producer_lanes l USING(lane_id) WHERE state='PENDING_SIGNATURE' AND producer=? ORDER BY o.rowid LIMIT 1`,
      )
      .get(hexToBytes(address(producer)))
    if (!row) return null
    const signing = domain(
      uint256(row.chain_id),
      address(bytesToHex(z.instanceof(Uint8Array).parse(row.registry))),
    )
    const digest = digestBlob(row.event_id)
    const payloadHash = hashPayload(z.instanceof(Uint8Array).parse(row.payload))
    const fields = {
      appId: digestBlob(row.app_id),
      producer,
      producerEpoch: BigInt(uint64(row.epoch)),
      streamId: digestBlob(row.stream_id),
      sequence: BigInt(uint64(row.sequence)),
      previousEventId: digestBlob(row.previous_event_id),
      schemaId: digestBlob(row.schema_id),
      eventType: z.number().int().parse(row.event_type),
      serviceClass: z.number().int().parse(row.service_class),
      createdAtMs: BigInt(uint64(row.created_at_ms)),
      payloadHash,
    }
    if (
      row.sequence_sort !== sequenceSort(uint64(row.sequence)) ||
      payloadHash !== digestBlob(row.payload_hash) ||
      hashEvent(signing, fields) !== digest ||
      !this.manifest.policy.authorizesProducer(fields, signing)
    )
      throw new Error('SIGNER_CONTEXT_MISMATCH')
    if (this.db.isTransaction)
      throw new Error('Signer requires committed event')
    const signature = signature65(await sign(digest))
    if (!(await matchesProducer(digest, signature, producer)))
      throw new Error('INVALID_SIGNER')
    this.db
      .prepare(
        "UPDATE outbox SET signature=?,state='READY_TO_SEND' WHERE event_id=? AND state='PENDING_SIGNATURE'",
      )
      .run(hexToBytes(signature), hexToBytes(digest))
    return digest
  }
}
