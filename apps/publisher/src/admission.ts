import type { Pool, PoolClient } from 'pg'
import { keccak256 } from 'viem'
import { encodedBatchSize, type Bytes32 } from '@blobbus/protocol'
import {
  publishEventSchema,
  verifyEnvelope,
  type PublishEventRequest,
  type ApplicationManifest,
} from '@blobbus/config'
import type { AdmissionPolicy } from './policy.js'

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
async function receipt(
  c: PoolClient,
  ctx: string,
  a: Authentic,
  result: Receipt['result'],
): Promise<Receipt | undefined> {
  const {
    rows: [q],
  } = await c.query(
    `SELECT q.accepted_at,q.deadline_at,q.policy_version,q.state,
       (SELECT id FROM publisher.conflict_evidence c WHERE c.lane_pk=q.lane_pk AND q.state='BLOCKED'
        ORDER BY c.detected_at,c.id LIMIT 1) AS conflict_id
       FROM publisher.queue_items q WHERE q.context_id=$1 AND q.event_id=$2`,
    [ctx, blob(a.id)],
  )
  if (q)
    return {
      eventId: a.id,
      laneId: a.laneId,
      sequence: a.e.sequence,
      result,
      acceptedAt: q.accepted_at.toISOString(),
      deadlineAt: q.deadline_at.toISOString(),
      policyVersion: q.policy_version,
      admissionState: q.state,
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
  await c.query(
    `INSERT INTO publisher.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
    args,
  )
  const same = await c.query(
    `SELECT 1 FROM publisher.event_contents WHERE (context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
    =($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    args,
  )
  if (!same.rowCount)
    throw new IntakeError(503, 'CONTENT_HASH_COLLISION_OR_CORRUPTION')
  const sigArgs = [
    ctx,
    blob(a.id),
    blob(keccak256(e.signature)),
    blob(e.signature),
  ]
  await c.query(
    `INSERT INTO publisher.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
    VALUES($1,$2,$3,$4,'VALID','BB-1','intake') ON CONFLICT DO NOTHING`,
    sigArgs,
  )
  const {
    rows: [sig],
  } = await c.query(
    'SELECT id FROM publisher.event_signatures WHERE (context_id,event_id,signature_hash,signature)=($1,$2,$3,$4)',
    sigArgs,
  )
  if (!sig) throw new IntakeError(503, 'CONTENT_HASH_COLLISION_OR_CORRUPTION')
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
  await c.query(
    `INSERT INTO publisher.lane_positions(lane_pk,sequence,context_id,first_authentic_event_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [lane, seq, ctx, id],
  )
  await c.query(
    'INSERT INTO publisher.position_candidates(lane_pk,sequence,context_id,event_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [lane, seq, ctx, id],
  )
  // Deterministic pair ordering makes redelivery idempotent. Each candidate is already authenticated.
  const conflict = await c.query(
    `WITH candidates AS (
    SELECT p.sequence,p.event_id,e.previous_event_id,
      (SELECT s.id FROM publisher.event_signatures s WHERE s.context_id=e.context_id AND s.event_id=e.event_id AND s.crypto_result='VALID' ORDER BY s.checked_at,s.id LIMIT 1) AS sig
    FROM publisher.position_candidates p JOIN publisher.event_contents e USING(context_id,event_id)
    WHERE p.lane_pk=$1 AND p.sequence BETWEEN $2::numeric-1 AND $2::numeric+1
  ), pairs AS (
    SELECT x.sequence AS sa,x.event_id AS ea,x.sig AS siga,y.sequence AS sb,y.event_id AS eb,y.sig AS sigb,
    CASE WHEN x.sequence=y.sequence THEN 'SAME_POSITION' ELSE 'PREDECESSOR_MISMATCH' END AS kind
    FROM candidates x JOIN candidates y ON
      (x.sequence=y.sequence AND x.event_id<y.event_id) OR (x.sequence+1=y.sequence AND x.event_id<>y.previous_event_id)
    WHERE x.event_id=$3 OR y.event_id=$3
  ), inserted AS (
    INSERT INTO publisher.conflict_evidence(context_id,lane_pk,sequence,kind,sequence_a,event_a,signature_a_id,sequence_b,event_b,signature_b_id,source_ref)
    SELECT $4,$1,sb,kind,sa,ea,siga,sb,eb,sigb,'intake' FROM pairs ON CONFLICT DO NOTHING RETURNING id
  ) SELECT kind,sb FROM pairs ORDER BY sb,kind LIMIT 1`,
    [lane, seq, id, ctx],
  )
  if (!conflict.rowCount) return
  await c.query(
    `UPDATE publisher.lane_positions p SET disputed=true WHERE p.lane_pk=$1 AND EXISTS
    (SELECT 1 FROM publisher.conflict_evidence e WHERE e.lane_pk=p.lane_pk AND e.sequence=p.sequence)`,
    [lane],
  )
  await c.query(
    "UPDATE publisher.lane_admission_state SET blocked_reason='CONFLICT',revision=revision+1 WHERE lane_pk=$1 AND blocked_reason IS NULL",
    [lane],
  )
  await c.query(
    "UPDATE publisher.queue_items SET state='BLOCKED',revision=revision+1 WHERE lane_pk=$1 AND state='QUEUED'",
    [lane],
  )
  await c.query(
    `UPDATE publisher.event_validation v SET verification='CONFLICT',
    reason_codes=array_append(reason_codes,'SEQUENCE_CONFLICT'), revision=revision+1, checked_at=clock_timestamp()
    WHERE v.context_id=$1 AND v.verification<>'CONFLICT' AND EXISTS
      (SELECT 1 FROM publisher.conflict_evidence ce WHERE ce.lane_pk=$2 AND (ce.event_a=v.event_id OR ce.event_b=v.event_id))`,
    [ctx, lane],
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
      p = this.config.policy,
      producer = blob(e.producer)
    const {
      rows: [global],
    } = await c.query(
      `SELECT a.*,x.chain_id,x.registry,x.app_id FROM publisher.admission_counters a JOIN publisher.contexts x ON x.id=a.context_id WHERE a.context_id=$1 FOR UPDATE OF a`,
      [ctx],
    )
    if (
      !global ||
      !global.config_digest.equals(Buffer.from(this.config.digest, 'hex')) ||
      global.policy_version !== p.version ||
      global.chain_id !== e.chainId ||
      !global.registry.equals(blob(e.registry)) ||
      !global.app_id.equals(blob(e.appId))
    )
      throw new IntakeError(503, 'DEPENDENCY_UNAVAILABLE', true)
    await c.query(
      `INSERT INTO publisher.producer_counters(context_id,producer,urgency_tokens,refill_at)
      VALUES ($1,$2,$3,transaction_timestamp()) ON CONFLICT DO NOTHING`,
      [ctx, producer, p.producerBurst],
    )
    const {
      rows: [counter],
    } = await c.query(
      'SELECT queued_count FROM publisher.producer_counters WHERE context_id=$1 AND producer=$2 FOR UPDATE',
      [ctx, producer],
    )
    const laneArgs = [
      blob(a.laneId),
      ctx,
      producer,
      e.producerEpoch,
      blob(e.streamId),
    ]
    await c.query(
      'INSERT INTO publisher.lanes(lane_id,context_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      laneArgs,
    )
    const {
      rows: [lane],
    } = await c.query(
      'SELECT id FROM publisher.lanes WHERE (lane_id,context_id,producer,producer_epoch,stream_id)=($1,$2,$3,$4,$5)',
      laneArgs,
    )
    if (!lane)
      throw new IntakeError(503, 'CONTENT_HASH_COLLISION_OR_CORRUPTION')
    await c.query(
      'INSERT INTO publisher.lane_admission_state(lane_pk) VALUES($1) ON CONFLICT DO NOTHING',
      [lane.id],
    )
    const {
      rows: [head],
    } = await c.query(
      'SELECT * FROM publisher.lane_admission_state WHERE lane_pk=$1 FOR UPDATE',
      [lane.id],
    )
    await saveContent(c, ctx, lane.id, a)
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
    const duplicate = await receipt(c, ctx, a, 'DUPLICATE')
    if (duplicate) return duplicate
    const conflict = await positions(c, ctx, lane.id, a)
    if (conflict) return conflict
    if (head.blocked_reason) return blockedLane(c, lane.id)
    if (!a.schemaValid)
      return new IntakeError(
        422,
        a.reason === 'INVALID_SCHEMA' ? 'SCHEMA_INVALID' : 'INVALID_REQUEST',
      )
    if (global.paused) return new IntakeError(503, 'INTAKE_PAUSED', true)
    if (
      BigInt(e.sequence) !== BigInt(head.contiguous_known_sequence) + 1n ||
      !head.contiguous_known_event_id.equals(blob(e.previousEventId))
    )
      return new IntakeError(409, 'PREDECESSOR_UNKNOWN', true)
    if (global.global_count >= p.globalCap)
      return new IntakeError(503, 'GLOBAL_BACKLOG_FULL', true)
    if (counter.queued_count >= p.producerCap)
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
    await c.query(
      'UPDATE publisher.admission_counters SET global_count=global_count+1,urgency_tokens=$2::numeric-$3,refill_at=greatest(refill_at,transaction_timestamp()),revision=revision+1 WHERE context_id=$1',
      [ctx, tokens.g, cost],
    )
    await c.query(
      'UPDATE publisher.producer_counters SET queued_count=queued_count+1,urgency_tokens=$3::numeric-$4,refill_at=greatest(refill_at,transaction_timestamp()),revision=revision+1 WHERE context_id=$1 AND producer=$2',
      [ctx, producer, tokens.p, cost],
    )
    const duration = urgent
      ? p.urgentMs
      : e.serviceClass === 2
        ? p.standardMs
        : p.bulkMs
    await c.query(
      `INSERT INTO publisher.queue_items(context_id,event_id,lane_pk,sequence,accepted_at,deadline_at,policy_version,admission_size,state,not_before)
      VALUES($1,$2,$3,$4,transaction_timestamp(),transaction_timestamp()+$5::int * interval '1 millisecond',$6,$7,'QUEUED',transaction_timestamp())`,
      [ctx, blob(a.id), lane.id, e.sequence, duration, p.version, size],
    )
    await c.query(
      'UPDATE publisher.lane_admission_state SET contiguous_known_sequence=$2,contiguous_known_event_id=$3,revision=revision+1 WHERE lane_pk=$1',
      [lane.id, e.sequence, blob(a.id)],
    )
    const accepted = await receipt(c, ctx, a, 'ACCEPTED')
    if (!accepted) throw new Error('Missing admission receipt')
    return accepted
  }
}
