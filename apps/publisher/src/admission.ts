import { recordPosition } from '@blobbus/db/positions'
import type { Pool, PoolClient } from 'pg'
import { keccak256 } from 'viem'
import { encodedBatchSize, type Bytes32 } from '@blobbus/protocol'
import {
  publishEventSchema,
  verifyEnvelope,
  type PublishEventRequest,
  type ApplicationManifest,
} from '@blobbus/config'
import { loadRuntimePolicy, type AdmissionPolicy } from './policy.js'

export class IntakeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryable = false,
    readonly details: Record<string, string> = {},
  ) {
    super(code)
  }
}
const blob = (hex: string) => Buffer.from(hex.slice(2), 'hex')
interface Receipt {
  eventId: Bytes32
  laneId: Bytes32
  sequence: string
  result: 'ACCEPTED' | 'DUPLICATE'
  acceptedAt: string
  deadlineAt: string
  policyVersion: number
  admissionState: string
  conflictId?: string
  statusUrl: string
}
interface Authentic {
  e: PublishEventRequest
  id: Bytes32
  laneId: Bytes32
  schemaValid: boolean
  reason: string
}
async function duplicateReceipt(
  c: PoolClient,
  ctx: string,
  a: Authentic,
): Promise<Receipt | undefined> {
  const {
    rows: [q],
  } = await c.query(
    `SELECT q.accepted_at,q.deadline_at,q.policy_version,q.state,
       (SELECT id FROM publisher.conflict_evidence c WHERE c.lane_pk=q.lane_pk AND a.blocked_reason='CONFLICT'
        ORDER BY c.detected_at,c.id LIMIT 1) AS conflict_id
       FROM publisher.queue_items q JOIN publisher.lane_admission_state a USING(lane_pk) WHERE q.context_id=$1 AND q.event_id=$2`,
    [ctx, blob(a.id)],
  )
  if (q)
    return {
      eventId: a.id,
      laneId: a.laneId,
      sequence: a.e.sequence,
      result: 'DUPLICATE',
      acceptedAt: q.accepted_at.toISOString(),
      deadlineAt: q.deadline_at.toISOString(),
      policyVersion: q.policy_version,
      admissionState: q.conflict_id ? 'BLOCKED' : q.state,
      ...(q.conflict_id ? { conflictId: q.conflict_id } : {}),
      statusUrl: '/v1/events/' + a.id,
    }
}

async function saveContent(
  c: PoolClient,
  ctx: string,
  lane: string,
  a: Authentic,
) {
  const e = a.e
  const args = [
    ctx,
    blob(a.id),
    lane,
    e.sequence,
    blob(e.previousEventId),
    blob(e.schemaId),
    e.eventType,
    e.createdAtMs,
    e.serviceClass,
    blob(keccak256(e.payload)),
    blob(e.payload),
  ]
  const sigArgs = [
    ctx,
    blob(a.id),
    blob(keccak256(e.signature)),
    blob(e.signature),
  ]
  const {
    rows: [inserted],
  } = await c.query(
    `WITH content AS (
       INSERT INTO publisher.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING 1
     ), signature AS (
       INSERT INTO publisher.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
       VALUES($1,$2,$12,$13,'VALID','BB-1','intake') ON CONFLICT DO NOTHING RETURNING 1
     ) SELECT EXISTS(SELECT FROM content) AS content, EXISTS(SELECT FROM signature) AS signature`,
    [...args, sigArgs[2], sigArgs[3]],
  )
  // A successful INSERT already stored the supplied bytes. On collision compare the
  // complete immutable row in a fresh statement snapshot before accepting a retry.
  if (!inserted.content) {
    const same = await c.query(
      `SELECT 1 FROM publisher.event_contents WHERE (context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
       =($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      args,
    )
    if (!same.rowCount)
      throw new IntakeError(503, 'CONTENT_HASH_COLLISION_OR_CORRUPTION')
  }
  if (!inserted.signature) {
    const same = await c.query(
      'SELECT 1 FROM publisher.event_signatures WHERE (context_id,event_id,signature_hash,signature)=($1,$2,$3,$4)',
      sigArgs,
    )
    if (!same.rowCount)
      throw new IntakeError(503, 'CONTENT_HASH_COLLISION_OR_CORRUPTION')
  }
  return Boolean(inserted.content)
}

// Inspect both neighbors. A successor may already exist as forensic GAP evidence.
async function positions(
  c: PoolClient,
  ctx: string,
  lane: string,
  a: Authentic,
) {
  const seq = a.e.sequence,
    id = blob(a.id)
  if (!(await recordPosition(c, 'publisher', ctx, lane, seq, id, 'intake')))
    return
  await c.query(
    "UPDATE publisher.lane_admission_state SET blocked_reason='CONFLICT',revision=revision+1 WHERE lane_pk=$1 AND blocked_reason IS NULL",
    [lane],
  )
  await c.query(
    "UPDATE publisher.queue_items SET state='BLOCKED',revision=revision+1 WHERE lane_pk=$1 AND state='QUEUED'",
    [lane],
  )
  return blockedLane(c, lane, id)
}

async function blockedLane(c: PoolClient, lane: string, id?: Buffer) {
  const {
    rows: [evidence],
  } = await c.query(
    `SELECT id,kind FROM publisher.conflict_evidence
    WHERE lane_pk=$1 AND ($2::bytea IS NULL OR event_a=$2 OR event_b=$2)
    ORDER BY detected_at,id LIMIT 1`,
    [lane, id ?? null],
  )
  if (!evidence) throw new Error('MISSING_CONFLICT_EVIDENCE')
  return new IntakeError(409, 'SEQUENCE_CONFLICT', false, {
    kind: evidence.kind,
    conflictId: evidence.id,
  })
}

export class AdmissionStore {
  constructor(
    readonly pool: Pool,
    readonly contextId: string,
    readonly manifest: ApplicationManifest,
    readonly config: AdmissionPolicy,
  ) {}
  activePolicy(db: Pool | PoolClient = this.pool) {
    return loadRuntimePolicy(db, this.contextId, this.manifest, this.config)
  }
  async admit(input: unknown, key?: string): Promise<Receipt> {
    let e: PublishEventRequest
    try {
      e = publishEventSchema.parse(input)
    } catch {
      throw new IntakeError(400, 'INVALID_REQUEST')
    }
    let result
    try {
      result = await verifyEnvelope(e, this.manifest)
    } catch (err) {
      if (err instanceof Error && err.message === 'EVENT_ID_MISMATCH')
        throw new IntakeError(409, 'EXPECTED_EVENT_ID_MISMATCH')
      throw new IntakeError(422, 'DOMAIN_MISMATCH')
    }
    if (!result.valid && !result.authenticAuthorized) {
      if (result.reason === 'UNAUTHORIZED_PRODUCER')
        throw new IntakeError(403, 'PRODUCER_NOT_ALLOWED')
      throw new IntakeError(422, 'INVALID_SIGNATURE')
    }
    if (e.sequence === '0') throw new IntakeError(400, 'INVALID_REQUEST')
    const a = {
      e,
      id: result.valid ? result.event.eventId : result.eventId,
      laneId: result.valid ? result.event.laneId : result.laneId,
      schemaValid: result.valid,
      reason: result.valid ? 'VALID' : result.reason,
    }
    if (key !== undefined && key !== a.id)
      throw new IntakeError(409, 'IDEMPOTENCY_KEY_MISMATCH')
    for (let attempt = 0; ; attempt++) {
      const c = await this.pool.connect()
      let discard = false,
        committing = false
      try {
        await c.query('BEGIN')
        const outcome = await this.accept(c, a)
        committing = true
        await c.query('COMMIT')
        if (outcome instanceof IntakeError) throw outcome
        return outcome
      } catch (err) {
        if (committing && err instanceof IntakeError) throw err
        try {
          await c.query('ROLLBACK')
        } catch {
          discard = true
        }
        if (
          !committing &&
          attempt < 2 &&
          err &&
          typeof err === 'object' &&
          'code' in err &&
          ['40001', '40P01'].includes(String(err.code))
        )
          continue
        if (committing) {
          discard = true
          throw new IntakeError(503, 'DEPENDENCY_UNAVAILABLE', true)
        }
        throw err
      } finally {
        c.release(discard)
      }
    }
  }

  private async accept(
    c: PoolClient,
    a: Authentic,
  ): Promise<Receipt | IntakeError> {
    const ctx = this.contextId,
      e = a.e,
      producer = blob(e.producer)
    const {
      rows: [global],
    } = await c.query(
      `SELECT a.*,x.chain_id,x.registry,x.app_id FROM publisher.admission_counters a JOIN publisher.contexts x ON x.id=a.context_id WHERE a.context_id=$1 FOR UPDATE OF a`,
      [ctx],
    )
    if (
      !global ||
      global.chain_id !== e.chainId ||
      !global.registry.equals(blob(e.registry)) ||
      !global.app_id.equals(blob(e.appId))
    )
      throw new IntakeError(503, 'DEPENDENCY_UNAVAILABLE', true)
    const { policy: p } = await this.activePolicy(c)
    const laneArgs = [
      blob(a.laneId),
      ctx,
      producer,
      e.producerEpoch,
      blob(e.streamId),
    ]
    // The context lock serializes creation. Existing lanes need only the locked
    // counter and head, with the complete immutable tuple checked on every call.
    const readLane = () =>
      c.query(
        `SELECT l.id,p.queued_count,h.blocked_reason,h.contiguous_known_sequence,h.contiguous_known_event_id
       FROM publisher.lanes l JOIN publisher.lane_admission_state h ON h.lane_pk=l.id
       JOIN publisher.producer_counters p ON p.context_id=l.context_id AND p.producer=l.producer
       WHERE (l.lane_id,l.context_id,l.producer,l.producer_epoch,l.stream_id)=($1,$2,$3,$4,$5)
       FOR UPDATE OF h,p`,
        laneArgs,
      )
    let lane = (await readLane()).rows[0]
    if (!lane) {
      await c.query(
        `WITH fresh AS (
           INSERT INTO publisher.lanes(lane_id,context_id,producer,producer_epoch,stream_id)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id
         ), counters AS (
           INSERT INTO publisher.producer_counters(context_id,producer,urgency_tokens,refill_at)
           VALUES($2,$3,$6,transaction_timestamp()) ON CONFLICT DO NOTHING
         ) INSERT INTO publisher.lane_admission_state(lane_pk)
           SELECT id FROM fresh UNION ALL SELECT id FROM publisher.lanes
           WHERE (lane_id,context_id,producer,producer_epoch,stream_id)=($1,$2,$3,$4,$5)
           ON CONFLICT DO NOTHING`,
        [...laneArgs, p.producerBurst],
      )
      lane = (await readLane()).rows[0]
      if (!lane)
        throw new IntakeError(503, 'CONTENT_HASH_COLLISION_OR_CORRUPTION')
    }
    const newContent = await saveContent(c, ctx, lane.id, a)
    await c.query(
      `INSERT INTO publisher.event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version)
      VALUES($1,$2,$3,$4,$5,'AUTHORIZED',$6) ON CONFLICT DO NOTHING`,
      [
        ctx,
        blob(a.id),
        a.schemaValid ? 'VALID' : 'INVALID',
        a.schemaValid ? [] : [a.reason],
        a.schemaValid
          ? 'VALID'
          : a.reason === 'INVALID_SCHEMA'
            ? 'INVALID'
            : 'UNCHECKED',
        this.manifest.manifestVersion,
      ],
    )
    if (!newContent) {
      const duplicate = await duplicateReceipt(c, ctx, a)
      if (duplicate) return duplicate
    }
    const conflict = await positions(c, ctx, lane.id, a)
    if (conflict) return conflict
    if (lane.blocked_reason) return blockedLane(c, lane.id)
    if (!a.schemaValid)
      return new IntakeError(
        422,
        a.reason === 'INVALID_SCHEMA' ? 'SCHEMA_INVALID' : 'INVALID_REQUEST',
      )
    if (global.paused) return new IntakeError(503, 'INTAKE_PAUSED', true)
    if (
      BigInt(e.sequence) !== BigInt(lane.contiguous_known_sequence) + 1n ||
      !lane.contiguous_known_event_id.equals(blob(e.previousEventId))
    )
      return new IntakeError(409, 'PREDECESSOR_UNKNOWN', true)
    if (global.global_count >= p.globalCap)
      return new IntakeError(503, 'GLOBAL_BACKLOG_FULL', true)
    if (lane.queued_count >= p.producerCap)
      return new IntakeError(429, 'PRODUCER_BACKLOG_FULL', true)
    const size = encodedBatchSize([(e.payload.length - 2) / 2]) - 224
    const urgent = e.serviceClass === 1
    // Compute elapsed duration in the database; the high-water timestamp
    // never goes backwards, and forward jumps can credit at most one burst.
    const {
      rows: [tokens],
    } = await c.query(
      `SELECT
      LEAST($3::numeric,g.urgency_tokens+$4::numeric*greatest(0,extract(epoch FROM(transaction_timestamp()-g.refill_at)))) AS g,
      LEAST($5::numeric,p.urgency_tokens+$6::numeric*greatest(0,extract(epoch FROM(transaction_timestamp()-p.refill_at)))) AS p
      FROM publisher.admission_counters g JOIN publisher.producer_counters p USING(context_id) WHERE g.context_id=$1 AND p.producer=$2`,
      [
        ctx,
        producer,
        p.globalBurst,
        p.globalRate,
        p.producerBurst,
        p.producerRate,
      ],
    )
    if (
      urgent &&
      (BigInt(tokens.g.split('.')[0]) < BigInt(size) ||
        BigInt(tokens.p.split('.')[0]) < BigInt(size))
    )
      return new IntakeError(429, 'URGENT_QUOTA_EXCEEDED', true)
    const cost = urgent ? size : 0
    const duration = urgent
      ? p.urgentMs
      : e.serviceClass === 2
        ? p.standardMs
        : p.bulkMs
    const {
      rows: [accepted],
    } = await c.query(
      `WITH global_update AS (
         UPDATE publisher.admission_counters SET global_count=global_count+1,urgency_tokens=$8::numeric-$10::numeric,
         refill_at=greatest(refill_at,transaction_timestamp()),revision=revision+1 WHERE context_id=$1
       ), producer_update AS (
         UPDATE publisher.producer_counters SET queued_count=queued_count+1,urgency_tokens=$9::numeric-$10::numeric,
         refill_at=greatest(refill_at,transaction_timestamp()),revision=revision+1 WHERE context_id=$1 AND producer=$11
       ), head_update AS (
         UPDATE publisher.lane_admission_state SET contiguous_known_sequence=$4,contiguous_known_event_id=$2,revision=revision+1 WHERE lane_pk=$3
       ) INSERT INTO publisher.queue_items(context_id,event_id,lane_pk,sequence,accepted_at,deadline_at,policy_version,admission_size,state,not_before)
         VALUES($1,$2,$3,$4,transaction_timestamp(),transaction_timestamp()+$5::int * interval '1 millisecond',$6,$7,'QUEUED',transaction_timestamp())
         RETURNING accepted_at,deadline_at`,
      [
        ctx,
        blob(a.id),
        lane.id,
        e.sequence,
        duration,
        p.version,
        size,
        tokens.g,
        tokens.p,
        cost,
        producer,
      ],
    )
    return {
      eventId: a.id,
      laneId: a.laneId,
      sequence: e.sequence,
      result: 'ACCEPTED',
      acceptedAt: accepted.accepted_at.toISOString(),
      deadlineAt: accepted.deadline_at.toISOString(),
      policyVersion: p.version,
      admissionState: 'QUEUED',
      statusUrl: '/v1/events/' + a.id,
    }
  }
}
