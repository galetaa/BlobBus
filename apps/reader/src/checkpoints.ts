import { decodeFunctionData, encodeFunctionData } from 'viem'
import { z } from 'zod'
import type { PoolClient, Pool } from 'pg'
import { checkpointAbi, type CallRpc } from '@blobbus/chain'
import type { ApplicationManifest } from '@blobbus/config'
import {
  address,
  bytes32,
  uint64,
  hashCheckpoint,
  deriveLaneId,
  matchesProducer,
} from '@blobbus/protocol'
import { dbBytes, inTransaction } from '@blobbus/db/transaction'
import {
  boundTransaction,
  RetrievalFailure,
  type Publication,
} from './retrieve.js'
import { addr, hash } from './wire.js'

const decimal = z.string().transform(uint64)
const announced = z.object({
  appId: hash,
  streamId: hash,
  producer: addr,
  producerEpoch: decimal,
  lastSequence: decimal,
  lastEventId: hash,
  issuedAtMs: decimal,
  checkpointId: hash,
  relayer: addr,
})
export async function retrieveCheckpoint(
  p: Omit<Publication, 'transport'>,
  manifest: ApplicationManifest,
  rpc: CallRpc,
) {
  const t = await boundTransaction(p, manifest, rpc),
    log = announced.parse(p.advertised)
  // Seven fixed fields, a bytes offset/length and the padded 65-byte EOA signature.
  if (t.input.length !== 2 + 2 * (4 + 32 * 12))
    throw new RetrievalFailure('INVALID_CHECKPOINT_CALL', 'CORRUPT')
  let decoded
  try {
    decoded = decodeFunctionData({ abi: checkpointAbi, data: t.input })
  } catch {
    throw new RetrievalFailure('INVALID_CHECKPOINT_CALL', 'CORRUPT')
  }
  const [raw, signature] = decoded.args
  const cp = {
    ...raw,
    producer: address(raw.producer.toLowerCase()),
    appId: bytes32(raw.appId),
    streamId: bytes32(raw.streamId),
    lastEventId: bytes32(raw.lastEventId),
  }
  const id = hashCheckpoint(manifest.domain, cp)
  if (
    encodeFunctionData({
      abi: checkpointAbi,
      functionName: 'publishCheckpoint',
      args: [raw, signature],
    }) !== t.input ||
    cp.appId !== manifest.appId ||
    cp.appId !== log.appId ||
    cp.streamId !== log.streamId ||
    cp.producer !== log.producer ||
    String(cp.producerEpoch) !== log.producerEpoch ||
    String(cp.lastSequence) !== log.lastSequence ||
    cp.lastEventId !== log.lastEventId ||
    String(cp.issuedAtMs) !== log.issuedAtMs ||
    p.actor !== log.relayer ||
    id !== log.checkpointId ||
    (cp.lastSequence === 0n) !== (BigInt(cp.lastEventId) === 0n) ||
    !(await matchesProducer(id, signature, cp.producer))
  )
    throw new RetrievalFailure('INVALID_CHECKPOINT_BINDING', 'CORRUPT')
  return {
    cp,
    id,
    signature,
    laneId: deriveLaneId(manifest.domain, cp),
    authorized: manifest.authorizesLane(
      cp.producer,
      String(cp.producerEpoch),
      cp.streamId,
    ),
    raw: t.input,
  }
}
export async function saveCheckpoint(
  c: PoolClient,
  ctx: string,
  pub: string,
  result: Awaited<ReturnType<typeof retrieveCheckpoint>>,
  version: number,
) {
  const { cp, id, signature, laneId, authorized } = result
  const lane = [
    ctx,
    dbBytes(laneId),
    dbBytes(cp.producer),
    String(cp.producerEpoch),
    dbBytes(cp.streamId),
  ]
  await c.query(
    'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    lane,
  )
  const {
    rows: [found],
  } = await c.query(
    'SELECT id FROM reader.lanes WHERE (context_id,lane_id,producer,producer_epoch,stream_id)=($1,$2,$3,$4,$5)',
    lane,
  )
  if (!found) throw new Error('CONTENT_HASH_COLLISION_OR_CORRUPTION')
  const args = [
    ctx,
    dbBytes(id),
    found.id,
    String(cp.lastSequence),
    dbBytes(cp.lastEventId),
    String(cp.issuedAtMs),
    authorized,
    version,
  ]
  await c.query(
    'INSERT INTO reader.checkpoint_contents VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
    args,
  )
  if (
    !(
      await c.query(
        `SELECT 1 FROM reader.checkpoint_contents WHERE (context_id,checkpoint_id,lane_pk,last_sequence,last_event_id,issued_at_ms,authorized,manifest_version)=($1,$2,$3,$4,$5,$6,$7,$8)`,
        args,
      )
    ).rowCount
  )
    throw new Error('CONTENT_HASH_COLLISION_OR_CORRUPTION')
  await c.query(
    'INSERT INTO reader.checkpoint_occurrences VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [pub, ctx, dbBytes(id), dbBytes(signature)],
  )
  await c.query(
    "UPDATE reader.publication_contents SET availability='AVAILABLE',retained_bytes=$2,verified_at=clock_timestamp() WHERE publication_id=$1",
    [pub, dbBytes(result.raw)],
  )
}
export const checkpointReason = `CASE WHEN NOT cp.authorized THEN 'DENIED' WHEN cp.evidence_state='CONFLICT' THEN 'SIGNED_CONTRADICTION'
        WHEN NOT cp.canonical THEN 'ORPHANED' WHEN NOT cp.finalized THEN 'PENDING_FINALITY' WHEN cp.halted_reason IS NOT NULL THEN 'READER_HALTED'
        WHEN cp.evidence_state='SATISFIED' THEN 'SIGNED_PREFIX_VERIFIED' WHEN cp.dirty THEN 'PROJECTION_PENDING' ELSE 'PREFIX_MISSING' END`
export async function evaluateCheckpoints(db: Pool, ctx: string) {
  return inTransaction(db, async (c) => {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtext('reader-checkpoints'),hashtext($1))",
      [ctx],
    )
    const result = await c.query(
      `WITH current AS (
      SELECT cp.*,${checkpointReason} AS reason
      FROM reader.checkpoint_status cp WHERE cp.context_id=$1
    ) INSERT INTO reader.checkpoint_evaluations(context_id,checkpoint_id,revision,status,verified_through,reason)
    SELECT q.context_id,q.checkpoint_id,coalesce(old.revision,0)+1,q.evidence_state,q.verified_through,q.reason FROM current q
    LEFT JOIN LATERAL (SELECT revision,status,verified_through,reason FROM reader.checkpoint_evaluations p
      WHERE p.context_id=q.context_id AND p.checkpoint_id=q.checkpoint_id ORDER BY revision DESC LIMIT 1) old ON true
    WHERE (q.evidence_state,q.verified_through,q.reason) IS DISTINCT FROM (old.status,old.verified_through,old.reason)
    ORDER BY q.checkpoint_id LIMIT 100`,
      [ctx],
    )
    return result.rowCount
  })
}
