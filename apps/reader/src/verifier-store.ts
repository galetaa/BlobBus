import {
  finishRetrievalRetry,
  settleRetrievalRetries,
} from './retrieval-retries.js'
import { retainQuarantine } from './quarantine.js'
import { sha256Hex } from '@blobbus/config'
import type { BlobSource, SourceObservation } from './retrieve.js'
import { retrieveCheckpoint, saveCheckpoint } from './checkpoints.js'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { keccak256 } from 'viem'
import type { ApplicationManifest } from '@blobbus/config'
import type { CallRpc } from '@blobbus/chain'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'
import { recordPosition } from '@blobbus/db/positions'
import {
  retrievePublication,
  RetrievalFailure,
  type Beacon,
  type RetrievedBatch,
} from './retrieve.js'

async function saveRecord(
  c: PoolClient,
  ctx: string,
  manifest: ApplicationManifest,
  pubId: string,
  index: number,
  { raw, result }: RetrievedBatch['records'][number],
) {
  const eventId = result.valid ? result.event.eventId : result.eventId
  const laneId = result.valid ? result.event.laneId : result.laneId
  const id = dbBytes(eventId),
    producer = dbBytes(raw.producer),
    sig = dbBytes(raw.signature)
  await c.query(
    'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [
      ctx,
      dbBytes(laneId),
      producer,
      String(raw.producerEpoch),
      dbBytes(raw.streamId),
    ],
  )
  const {
    rows: [l],
  } = await c.query(
    'SELECT id FROM reader.lanes WHERE context_id=$1 AND lane_id=$2 AND producer=$3 AND producer_epoch=$4 AND stream_id=$5',
    [
      ctx,
      dbBytes(laneId),
      producer,
      String(raw.producerEpoch),
      dbBytes(raw.streamId),
    ],
  )
  if (!l) throw new Error('CONTENT_HASH_COLLISION_OR_CORRUPTION')
  const args = [
    ctx,
    id,
    l.id,
    String(raw.sequence),
    dbBytes(raw.previousEventId),
    dbBytes(raw.schemaId),
    raw.eventType,
    String(raw.createdAtMs),
    raw.serviceClass,
    dbBytes(keccak256(raw.payload)),
    dbBytes(raw.payload),
  ]
  await c.query(
    `INSERT INTO reader.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
    args,
  )
  if (
    !(
      await c.query(
        `SELECT 1 FROM reader.event_contents WHERE (context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)=
    ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        args,
      )
    ).rowCount
  )
    throw new Error('CONTENT_HASH_COLLISION_OR_CORRUPTION')
  const reason = result.valid ? 'VALID' : result.reason
  const authentic = result.valid || result.authenticAuthorized
  const signature = [ctx, id, dbBytes(keccak256(raw.signature)), sig]
  await c.query(
    `INSERT INTO reader.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
    VALUES($1,$2,$3,$4,$5,'BB-1',$6) ON CONFLICT DO NOTHING`,
    [...signature, reason === 'INVALID_SIGNATURE' ? 'INVALID' : 'VALID', pubId],
  )
  const {
    rows: [s],
  } = await c.query(
    'SELECT id FROM reader.event_signatures WHERE (context_id,event_id,signature_hash,signature)=($1,$2,$3,$4)',
    signature,
  )
  if (!s) throw new Error('CONTENT_HASH_COLLISION_OR_CORRUPTION')
  await c.query(
    `INSERT INTO reader.event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(context_id,event_id) DO UPDATE SET verification=excluded.verification,reason_codes=excluded.reason_codes,
    schema_result=excluded.schema_result,authorization_result=excluded.authorization_result,revision=event_validation.revision+1,checked_at=clock_timestamp()
    WHERE event_validation.verification<>'CONFLICT' AND (event_validation.verification='INVALID' AND excluded.verification='VALID'
    OR event_validation.authorization_result<>'AUTHORIZED' AND excluded.authorization_result='AUTHORIZED')`,
    [
      ctx,
      id,
      result.valid ? 'VALID' : 'INVALID',
      result.valid ? [] : [reason],
      result.valid
        ? 'VALID'
        : reason === 'INVALID_SCHEMA'
          ? 'INVALID'
          : 'UNCHECKED',
      authentic
        ? 'AUTHORIZED'
        : reason === 'UNAUTHORIZED_PRODUCER'
          ? 'UNAUTHORIZED'
          : 'UNCHECKED',
      manifest.manifestVersion,
    ],
  )
  await c.query(
    `INSERT INTO reader.event_occurrences(publication_id,record_index,context_id,event_id,signature_id,record_result,authentic_authorized)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [pubId, index, ctx, id, s.id, reason, authentic],
  )
  if (authentic && raw.sequence >= 1n)
    await recordPosition(
      c,
      'reader',
      ctx,
      l.id,
      String(raw.sequence),
      id,
      pubId,
    )
}
export async function verifyNext(
  db: Pool,
  ctx: string,
  manifest: ApplicationManifest,
  rpc: CallRpc,
  beacon: Beacon,
  sourceId: string,
  sources: readonly BlobSource[] = [{ name: 'network' }],
) {
  await settleRetrievalRetries(db, ctx)
  const worker = randomUUID()
  const {
    rows: [p],
  } = await db.query(
    `WITH picked AS (
    SELECT j.publication_id,o.id AS operation_id FROM reader.retrieval_jobs j JOIN reader.publications p ON p.id=j.publication_id
    JOIN reader.scan_cursors sc ON sc.context_id=p.context_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
    LEFT JOIN reader.retrieval_retries o ON o.publication_id=j.publication_id AND o.finished_at IS NULL AND o.expires_at>statement_timestamp()
    WHERE p.context_id=$1 AND sc.manifest_digest=$3 AND sc.halted_reason IS NULL AND p.direct_call AND b.canonical AND
    ((j.state IN ('PENDING','RETRY') AND (o.id IS NOT NULL OR j.next_attempt_at<=clock_timestamp())) OR (j.state='IN_PROGRESS' AND j.lease_until<=clock_timestamp()))
    ORDER BY (o.id IS NOT NULL) DESC,j.next_attempt_at,b.number,p.log_index LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (UPDATE reader.retrieval_jobs j SET state='IN_PROGRESS',lease_owner=$2,lease_until=clock_timestamp()+interval '60 seconds',
    attempts=attempts+1,generation=generation+1 FROM picked WHERE j.publication_id=picked.publication_id RETURNING j.publication_id,j.generation,picked.operation_id),
  operation AS (UPDATE reader.retrieval_retries o SET started_at=coalesce(o.started_at,clock_timestamp()),generation=claimed.generation
    FROM claimed WHERE o.id=claimed.operation_id AND o.finished_at IS NULL RETURNING o.id,o.source_selector)
  SELECT p.*,b.number,claimed.generation,claimed.operation_id,operation.source_selector,
    (claimed.operation_id IS NOT NULL AND operation.id IS NULL) AS closed_command FROM claimed
  LEFT JOIN operation ON operation.id=claimed.operation_id JOIN reader.publications p ON p.id=claimed.publication_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash`,
    [ctx, worker, Buffer.from(manifest.digest, 'hex')],
  )
  if (!p) return { state: 'IDLE' }
  if (p.closed_command) {
    // The deadline sweeper won the row lock after the command was selected.
    await db.query(
      "UPDATE reader.retrieval_jobs SET state='RETRY',lease_owner=NULL,lease_until=NULL WHERE publication_id=$1 AND lease_owner=$2 AND generation=$3",
      [p.id, worker, p.generation],
    )
    return { publicationId: String(p.id), state: 'RETRIEVAL_COMMAND_CLOSED' }
  }
  const observations: SourceObservation[] = []
  let checkpoint: Awaited<ReturnType<typeof retrieveCheckpoint>> | undefined
  let bundle: RetrievedBatch | undefined, fail: RetrievalFailure | undefined
  const selected = p.source_selector
    ? sources.filter((s) => s.name === p.source_selector)
    : sources
  try {
    if (p.source_selector && !selected.length)
      throw new RetrievalFailure('SOURCE_NOT_CONFIGURED')
    const pub = {
      id: p.id,
      transport: p.transport,
      actor: dbHex(p.publisher),
      txHash: dbHex(p.tx_hash),
      txIndex: BigInt(p.transaction_index),
      blockHash: dbHex(p.block_hash),
      blockNumber: BigInt(p.number),
      advertised: p.advertised,
    }
    if (p.transport === 'CHECKPOINT')
      checkpoint = await retrieveCheckpoint(pub, manifest, rpc)
    else
      bundle = await retrievePublication(
        pub,
        manifest,
        rpc,
        beacon,
        selected,
        observations,
      )
  } catch (err) {
    fail =
      err instanceof RetrievalFailure
        ? err
        : new RetrievalFailure('SOURCE_UNAVAILABLE')
  }
  return inTransaction(db, async (c) => {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtext('reader-records'),hashtext($1))",
      [ctx],
    )
    const claim = await c.query(
      "SELECT 1 FROM reader.retrieval_jobs WHERE publication_id=$1 AND lease_owner=$2 AND generation=$3 AND lease_until>clock_timestamp() AND state='IN_PROGRESS' FOR UPDATE",
      [p.id, worker, p.generation],
    )
    if (!claim.rowCount) throw new Error('RETRIEVAL_LEASE_LOST')
    const attempts = observations.length
      ? observations.map((o) => ({
          id: o.source === 'network' ? sourceId : o.source,
          outcome: o.outcome,
          reason: o.reason,
          sha256: o.sha256,
          material: o.material,
        }))
      : fail?.code === 'SOURCE_NOT_CONFIGURED'
        ? []
        : [
            {
              id: sourceId,
              outcome: bundle || checkpoint ? 'AVAILABLE' : fail!.availability,
              reason: fail?.code ?? null,
              material: fail?.material,
              sha256: bundle?.bytes
                ? sha256Hex(bundle.bytes)
                : (fail?.observedSha256 ?? null),
            },
          ]
    for (const [order, observation] of attempts.entries()) {
      const digest = observation.sha256
        ? Buffer.from(observation.sha256, 'hex')
        : null
      const material = observation.material
      if (material && (!digest || observation.outcome !== 'CORRUPT'))
        throw new Error('QUARANTINE_OBSERVATION_MISMATCH')
      const quarantine = material
        ? await retainQuarantine(c, p.id, digest!, material)
        : null
      await c.query(
        `INSERT INTO reader.retrieval_observations(publication_id,generation,source_order,source_id,outcome,reason,observed_sha256,
         quarantine_id,supplied_commitment,supplied_proof,beacon_commitment) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          p.id,
          p.generation,
          order,
          observation.id,
          observation.outcome,
          observation.reason,
          digest,
          quarantine,
          material?.commitment ? dbBytes(material.commitment) : null,
          material?.proof ? dbBytes(material.proof) : null,
          material?.beaconCommitment
            ? dbBytes(material.beaconCommitment)
            : null,
        ],
      )
    }
    // Fence a command that expired, was orphaned or encountered HALT during I/O.
    if (p.operation_id) {
      const {
        rows: [guard],
      } = await c.query(
        `SELECT o.finished_at,o.expires_at<=clock_timestamp() AS expired,b.canonical,sc.halted_reason
        FROM reader.retrieval_retries o JOIN reader.publications p ON p.id=o.publication_id JOIN reader.chain_blocks b USING(chain_id,block_hash)
        JOIN reader.scan_cursors sc ON sc.context_id=p.context_id WHERE o.id=$1 AND o.generation=$2 FOR UPDATE OF o FOR SHARE OF b,sc`,
        [p.operation_id, p.generation],
      )
      const stopped = guard?.expired
        ? 'RETRIEVAL_EXPIRED'
        : guard?.halted_reason
          ? 'READER_HALTED'
          : !guard?.canonical
            ? 'PUBLICATION_ORPHANED'
            : null
      if (
        !guard ||
        guard.finished_at ||
        stopped ||
        fail?.code === 'SOURCE_NOT_CONFIGURED'
      ) {
        const error = stopped ?? fail?.code ?? 'RETRIEVAL_EXPIRED'
        await c.query(
          "UPDATE reader.retrieval_jobs SET state='RETRY',lease_owner=NULL,lease_until=NULL WHERE publication_id=$1",
          [p.id],
        )
        if (guard && !guard.finished_at)
          await finishRetrievalRetry(
            c,
            p.operation_id,
            p.generation,
            undefined,
            error,
          )
        return { publicationId: String(p.id), state: error }
      }
    }
    if (checkpoint)
      await saveCheckpoint(c, ctx, p.id, checkpoint, manifest.manifestVersion)
    else if (bundle) {
      await c.query(
        `UPDATE reader.publication_contents SET retained_bytes=$2,batch_hash=$3,retained_blob=$4,structure_status=$5,availability='AVAILABLE',
        verification_evidence=$6,verified_at=clock_timestamp() WHERE publication_id=$1`,
        [
          p.id,
          bundle.bytes ? Buffer.from(bundle.bytes) : null,
          bundle.bytes ? dbBytes(keccak256(bundle.bytes)) : null,
          bundle.blob ? Buffer.from(bundle.blob) : null,
          bundle.structure,
          JSON.stringify(bundle.proof),
        ],
      )
      if (bundle.blob && bundle.proof.versionedHash)
        await c.query(
          'INSERT INTO reader.archive_jobs(content_id,context_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
          [p.id, ctx],
        )
      for (const [i, r] of bundle.records.entries())
        await saveRecord(c, ctx, manifest, p.id, i, r)
    } else
      await c.query(
        `UPDATE reader.publication_contents SET availability=CASE WHEN availability='CORRUPT' AND $2='UNAVAILABLE'
          THEN availability ELSE $2 END WHERE publication_id=$1`,
        [p.id, fail!.availability],
      )
    await c.query(
      `UPDATE reader.retrieval_jobs SET state=$2,lease_owner=NULL,lease_until=NULL,last_reason=$3,
      next_attempt_at=clock_timestamp()+least(60,1<<least(6,attempts))*interval '1 second' WHERE publication_id=$1`,
      [p.id, bundle || checkpoint ? 'DONE' : 'RETRY', fail?.code ?? null],
    )
    if (p.operation_id)
      await finishRetrievalRetry(
        c,
        p.operation_id,
        p.generation,
        bundle?.structure,
        fail?.code ?? null,
      )
    return {
      publicationId: String(p.id),
      state: checkpoint
        ? 'CHECKPOINT_VERIFIED'
        : (bundle?.structure ?? fail!.availability),
    }
  })
}
