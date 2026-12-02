import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'
import { readerRecoveryOperation, readerRecoveryRequest, readerRecoveryResult, readerRecoveryState } from '@blobbus/config/reader-recovery'
import type { HeaderScanner } from './scanner.js'

function receipt(row: QueryResultRow, appId: string) {
  return readerRecoveryOperation.parse({ operationId: row.id, appId, actorId: row.actor_id, requestId: row.request_id,
    action: row.action, expectedRevision: row.expected_revision, fromBlock: row.from_block, toBlock: row.to_block,
    laneId: row.lane_id ? dbHex(row.lane_id) : undefined, reason: row.reason,
    status: row.error_code ? 'FAILED' : row.result ? 'SUCCEEDED' : row.started_at ? 'RUNNING' : 'PENDING',
    phase: row.phase, nextBlock: row.next_block, generation: row.generation, submittedAt: row.submitted_at.toISOString(), expiresAt: row.expires_at.toISOString(),
    startedAt: row.started_at?.toISOString(), finishedAt: row.finished_at?.toISOString(), result: row.result ?? undefined, error: row.error_code ?? undefined,
    statusUrl: '/v1/control/operations/' + row.id })
}
export async function recoveryState(db: Pool, ctx: string, appId: string) {
  const { rows: [row] } = await db.query(`SELECT s.*,x.deployment_start_block,
    (SELECT id FROM reader.recovery_operations WHERE context_id=x.id AND finished_at IS NULL) AS active_operation
    FROM reader.scan_cursors s JOIN reader.contexts x ON x.id=s.context_id WHERE x.id=$1 AND x.app_id=$2`, [ctx, dbBytes(appId)])
  if (!row) throw new Error('NOT_FOUND')
  return readerRecoveryState.parse({ appId, contextId: ctx, revision: row.revision, manifestSha256: row.manifest_digest.toString('hex'),
    deploymentBlock: row.deployment_start_block, scannedThrough: row.last_number, finalizedThrough: row.finalized_number,
    finalizedHash: row.finalized_hash ? dbHex(row.finalized_hash) : null, haltedReason: row.halted_reason, activeOperationId: row.active_operation })
}
export async function submitRecovery(db: Pool, ctx: string, appId: string, actorId: string, key: string, input: unknown, requestId: string) {
  const request = readerRecoveryRequest.parse(input)
  if (request.appId !== appId) throw new Error('SCOPE_DENIED')
  return inTransaction(db, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['reader.recovery/' + ctx])
    const { rows: [prior] } = await client.query('SELECT * FROM reader.recovery_operations WHERE actor_id=$1 AND command_key=$2', [actorId, key])
    if (prior) {
      if (prior.context_id !== ctx || prior.action !== request.action || prior.expected_revision !== request.expectedRevision ||
          prior.from_block !== request.fromBlock || prior.to_block !== request.toBlock || prior.reason !== request.reason ||
          (prior.lane_id ? dbHex(prior.lane_id) : undefined) !== request.laneId) throw new Error('IDEMPOTENCY_KEY_REUSED')
      return receipt(prior, appId)
    }
    const { rows: [state] } = await client.query(`SELECT s.*,x.deployment_start_block FROM reader.scan_cursors s
      JOIN reader.contexts x ON x.id=s.context_id WHERE x.id=$1 AND x.app_id=$2 FOR UPDATE OF s`, [ctx, dbBytes(appId)])
    if (!state) throw new Error('NOT_FOUND')
    if (state.revision !== request.expectedRevision) throw new Error('REVISION_CONFLICT')
    if (state.halted_reason !== null) throw new Error('READER_HALTED')
    if (state.finalized_number === null || BigInt(request.fromBlock) < BigInt(state.deployment_start_block) ||
        BigInt(request.toBlock) > BigInt(state.finalized_number)) throw new Error('RECOVERY_RANGE_NOT_FINALIZED')
    if ((await client.query('SELECT 1 FROM reader.recovery_operations WHERE context_id=$1 AND finished_at IS NULL', [ctx])).rowCount)
      throw new Error('RECOVERY_PENDING')
    if (request.laneId) {
      const { rows: [lane] } = await client.query(`SELECT p.first_gap,p.conflict_at,
        EXISTS(SELECT 1 FROM reader.checkpoint_status cp WHERE cp.lane_pk=l.id AND cp.authorized AND cp.finalized AND cp.evidence_state='FINALIZED_UNRESOLVED') AS unresolved_checkpoint
        FROM reader.lanes l LEFT JOIN reader.lane_projections p ON p.lane_pk=l.id WHERE l.context_id=$1 AND l.lane_id=$2`, [ctx, dbBytes(request.laneId)])
      if (!lane) throw new Error('READER_LANE_NOT_FOUND')
      if (lane.conflict_at !== null) throw new Error('RECOVERY_CONFLICT_RETAINED')
      if (lane.first_gap === null && !lane.unresolved_checkpoint) throw new Error('READER_LANE_NOT_GAPPED')
    }
    const { rows: [operation] } = await client.query(`INSERT INTO reader.recovery_operations
      (context_id,actor_id,command_key,request_id,action,expected_revision,lane_id,from_block,to_block,next_block,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$10) RETURNING *`,
    [ctx, actorId, key, requestId, request.action, request.expectedRevision, request.laneId ? dbBytes(request.laneId) : null, request.fromBlock, request.toBlock, request.reason])
    return receipt(operation, appId)
  })
}
export async function readRecovery(db: Pool, ctx: string, appId: string, id: string, actorId: string, inspect: boolean) {
  const { rows: [row] } = await db.query(`SELECT o.* FROM reader.recovery_operations o JOIN reader.contexts x ON x.id=o.context_id
    WHERE o.context_id=$1 AND x.app_id=$2 AND o.id=$3 AND (o.actor_id=$4 OR $5)`, [ctx, dbBytes(appId), id, actorId, inspect])
  return row ? receipt(row, appId) : null
}
async function guard(client: PoolClient, id: string, generation: string) {
  const result = await client.query(`SELECT 1 FROM reader.recovery_operations WHERE id=$1 AND generation=$2 AND finished_at IS NULL
    AND lease_until>clock_timestamp() AND expires_at>clock_timestamp() FOR UPDATE`, [id, generation])
  if (!result.rowCount) throw new Error('RECOVERY_LEASE_LOST')
}
async function resultFor(client: PoolClient, operation: QueryResultRow) {
  const { rows: [totals] } = await client.query(`SELECT count(*) FILTER(WHERE pc.availability IN ('UNAVAILABLE','CORRUPT'))::text AS unavailable,
    count(*) FILTER(WHERE pc.structure_status='STRUCTURE_INVALID' OR j.state='UNSUPPORTED')::text AS invalid,
    count(*) FILTER(WHERE j.state IN ('PENDING','IN_PROGRESS') OR (j.state='RETRY' AND pc.availability='UNKNOWN'))::text AS pending
    FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
    JOIN reader.publication_contents pc ON pc.publication_id=p.id JOIN reader.retrieval_jobs j ON j.publication_id=p.id
    WHERE p.context_id=$1 AND b.number BETWEEN $2 AND $3 AND b.canonical`, [operation.context_id, operation.from_block, operation.to_block])
  const dirty = await client.query(`SELECT 1 FROM reader.projection_work w JOIN reader.lanes l ON l.id=w.lane_pk WHERE l.context_id=$1 LIMIT 1`, [operation.context_id])
  if (totals.pending !== '0' || dirty.rowCount) return null
  if (totals.unavailable !== '0') throw new Error('RECOVERY_BYTES_UNAVAILABLE')
  if (totals.invalid !== '0') throw new Error('RECOVERY_INVALID_PUBLICATIONS')
  let lane: QueryResultRow | undefined
  if (operation.lane_id) {
    const result = await client.query(`SELECT p.*,EXISTS(SELECT 1 FROM reader.checkpoint_status cp WHERE cp.lane_pk=l.id
      AND cp.authorized AND cp.finalized AND cp.evidence_state<>'SATISFIED') AS unresolved_checkpoint
      FROM reader.lanes l LEFT JOIN reader.lane_projections p ON p.lane_pk=l.id WHERE l.context_id=$1 AND l.lane_id=$2`, [operation.context_id, operation.lane_id])
    lane = result.rows[0]
    if (!lane || lane.first_gap !== null || lane.conflict_at !== null || lane.unresolved_checkpoint) throw new Error('RECOVERY_GAP_UNRESOLVED')
  }
  return readerRecoveryResult.parse({ fromBlock: operation.from_block, throughBlock: operation.to_block, publicationsObserved: operation.publications_observed,
    unavailablePublications: totals.unavailable, invalidPublications: totals.invalid, pendingRetrievals: totals.pending,
    ...(lane ? { laneId: dbHex(operation.lane_id), finalizedSequence: lane.finalized_sequence, observedSequence: lane.observed_sequence } : {}) })
}

export async function runRecovery(db: Pool, ctx: string, scanner: HeaderScanner) {
  const operation = await inTransaction(db, async client => {
    const { rows: [row] } = await client.query(`SELECT o.*,s.halted_reason,o.expires_at<=clock_timestamp() AS expired
      FROM reader.recovery_operations o JOIN reader.scan_cursors s ON s.context_id=o.context_id
      WHERE o.context_id=$1 AND o.finished_at IS NULL AND (o.lease_until IS NULL OR o.lease_until<=clock_timestamp())
      ORDER BY o.submitted_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`, [ctx])
    if (!row) return null
    if (row.expired || row.halted_reason !== null) {
      await client.query('UPDATE reader.recovery_operations SET finished_at=clock_timestamp(),error_code=$2,lease_until=NULL WHERE id=$1',
        [row.id, row.expired ? 'RECOVERY_EXPIRED' : 'READER_HALTED'])
      return null
    }
    const { rows: [claimed] } = await client.query(`UPDATE reader.recovery_operations SET started_at=coalesce(started_at,clock_timestamp()),
      generation=generation+1,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING *`, [row.id])
    return claimed
  })
  if (!operation) return false
  try {
    if (operation.phase === 'SCAN') {
      const from = BigInt(operation.next_block), end = from + 31n < BigInt(operation.to_block) ? from + 31n : BigInt(operation.to_block)
      const scanned = await scanner.rescanRange(from, end, client => guard(client, operation.id, operation.generation))
      await inTransaction(db, async client => {
        await guard(client, operation.id, operation.generation)
        const done = scanned.through === operation.to_block
        await client.query(`UPDATE reader.recovery_operations SET next_block=$3,phase=$4,publications_observed=publications_observed+$5,lease_until=NULL
          WHERE id=$1 AND generation=$2`, [operation.id, operation.generation, done ? scanned.through : String(BigInt(scanned.through)+1n), done ? 'VERIFY' : 'SCAN', scanned.publications])
      })
    } else {
      await inTransaction(db, async client => {
        const { rows: [state] } = await client.query('SELECT halted_reason FROM reader.scan_cursors WHERE context_id=$1 FOR SHARE', [ctx])
        await guard(client, operation.id, operation.generation)
        if (!state || state.halted_reason !== null) throw new Error('READER_HALTED')
        const result = await resultFor(client, operation)
        if (result) await client.query('UPDATE reader.recovery_operations SET finished_at=clock_timestamp(),result=$3,lease_until=NULL WHERE id=$1 AND generation=$2', [operation.id, operation.generation, result])
        else await client.query('UPDATE reader.recovery_operations SET lease_until=NULL WHERE id=$1 AND generation=$2', [operation.id, operation.generation])
      })
    }
    return true
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    const terminal = ['READER_HALTED','FINALIZED_HISTORY_CONFLICT','DOMAIN_MISMATCH','CONTEXT_MISMATCH','RECOVERY_RANGE_NOT_FINALIZED',
      'RECOVERY_BYTES_UNAVAILABLE','RECOVERY_INVALID_PUBLICATIONS','RECOVERY_GAP_UNRESOLVED','LOG_RANGE_MISMATCH'].includes(code)
    await db.query(`UPDATE reader.recovery_operations SET lease_until=NULL,finished_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END,
      error_code=CASE WHEN $3 THEN $4 ELSE NULL END WHERE id=$1 AND generation=$2 AND finished_at IS NULL`, [operation.id, operation.generation, terminal, code])
    if (!terminal && code !== 'SCAN_CHANGED' && code !== 'RECOVERY_LEASE_LOST') throw new Error('READER_RECOVERY_UNAVAILABLE')
    return true
  }
}
