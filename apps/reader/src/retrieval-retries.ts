import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { z } from 'zod'
import {
  retrievalRetryOperation,
  retrievalRetryRequest,
  type retrievalSource,
} from '@blobbus/config/reader-view'
import { dbBytes, inTransaction } from '@blobbus/db/transaction'

type Source = z.infer<typeof retrievalSource>

function receipt(row: QueryResultRow, appId: string) {
  return retrievalRetryOperation.parse({
    operationId: row.id,
    action: 'RETRY_RETRIEVAL',
    actorId: row.actor_id,
    appId,
    publicationId: row.publication_id,
    reason: row.reason,
    source: row.source_selector ?? undefined,
    expectedGeneration: row.requested_generation ?? undefined,
    status: row.error_code
      ? 'FAILED'
      : row.result
        ? 'SUCCEEDED'
        : row.started_at
          ? 'RUNNING'
          : 'PENDING',
    submittedAt: row.submitted_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    startedAt: row.started_at?.toISOString(),
    finishedAt: row.finished_at?.toISOString(),
    generation: row.generation ?? undefined,
    result: row.result ?? undefined,
    error: row.error_code ?? undefined,
    requestId: row.request_id,
    statusUrl: '/v1/control/operations/' + row.id,
  })
}

export async function submitRetrievalRetry(
  db: Pool,
  ctx: string,
  appId: string,
  actor: string,
  publicationId: string,
  key: string,
  body: unknown,
  requestId: string,
  allowed: readonly Source[],
) {
  const { reason, source, expectedGeneration } = retrievalRetryRequest.parse(body)
  return inTransaction(db, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'reader.retry/' + actor + '/' + key,
    ])
    const {
      rows: [prior],
    } = await c.query(
      'SELECT * FROM reader.retrieval_retries WHERE actor_id=$1 AND command_key=$2',
      [actor, key],
    )
    if (prior) {
      if (
        prior.context_id !== ctx ||
        prior.publication_id !== publicationId ||
        prior.reason !== reason ||
        prior.source_selector !== (source ?? null) ||
        prior.requested_generation !== (expectedGeneration ?? null)
      )
        throw new Error('IDEMPOTENCY_KEY_REUSED')
      return receipt(prior, appId)
    }
    const {
      rows: [target],
    } = await c.query(
      `SELECT j.state,j.generation,p.transport,p.direct_call,b.canonical,pc.availability,sc.halted_reason FROM reader.publications p
      JOIN reader.contexts x ON x.id=p.context_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      JOIN reader.scan_cursors sc ON sc.context_id=x.id JOIN reader.publication_contents pc ON pc.publication_id=p.id
      JOIN reader.retrieval_jobs j ON j.publication_id=p.id WHERE x.id=$1 AND x.app_id=$2 AND p.id=$3 FOR UPDATE OF j`,
      [ctx, dbBytes(appId), publicationId],
    )
    if (!target) throw new Error('NOT_FOUND')
    if (expectedGeneration !== undefined && target.generation !== expectedGeneration)
      throw new Error('REVISION_CONFLICT')
    if (target.halted_reason) throw new Error('READER_HALTED')
    if (
      !target.direct_call ||
      !target.canonical ||
      !['UNAVAILABLE', 'CORRUPT'].includes(target.availability)
    )
      throw new Error('RETRIEVAL_NOT_ELIGIBLE')
    if (
      source &&
      (!allowed.includes(source) ||
        (target.transport !== 'BLOB' && source !== 'network'))
    )
      throw new Error('SOURCE_NOT_CONFIGURED')
    const {
      rows: [operation],
    } = await c.query(
      `INSERT INTO reader.retrieval_retries(context_id,publication_id,actor_id,command_key,reason,source_selector,request_id,requested_generation)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,
      [ctx, publicationId, actor, key, reason, source ?? null, requestId, expectedGeneration ?? null],
    )
    if (!operation) throw new Error('RETRIEVAL_RETRY_PENDING')
    return receipt(operation, appId)
  })
}

export async function readRetrievalRetry(
  db: Pool,
  ctx: string,
  appId: string,
  id: string,
  actor: string,
  inspect: boolean,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT o.* FROM reader.retrieval_retries o JOIN reader.contexts x ON x.id=o.context_id
    WHERE o.context_id=$1 AND x.app_id=$2 AND o.id=$3 AND (o.actor_id=$4 OR $5)`,
    [ctx, dbBytes(appId), id, actor, inspect],
  )
  if (!row) throw new Error('NOT_FOUND')
  return receipt(row, appId)
}

// An operation has a deadline even when RPCs are down or the scanner is halted.
export async function settleRetrievalRetries(db: Pool, ctx: string) {
  await db.query(
    `UPDATE reader.retrieval_retries o SET finished_at=clock_timestamp(),
    error_code=CASE WHEN o.expires_at<=statement_timestamp() THEN 'RETRIEVAL_EXPIRED'
      WHEN sc.halted_reason IS NOT NULL THEN 'READER_HALTED' WHEN NOT b.canonical THEN 'PUBLICATION_ORPHANED' END,
    result=CASE WHEN o.expires_at>statement_timestamp() AND sc.halted_reason IS NULL AND b.canonical AND j.state='DONE' AND pc.availability='AVAILABLE'
      THEN jsonb_strip_nulls(jsonb_build_object('outcome','ALREADY_AVAILABLE','availability','AVAILABLE','batchStatus',pc.structure_status,'generation',j.generation::text)) END
    FROM reader.publications p JOIN reader.chain_blocks b USING(chain_id,block_hash) JOIN reader.scan_cursors sc ON sc.context_id=p.context_id
    JOIN reader.retrieval_jobs j ON j.publication_id=p.id JOIN reader.publication_contents pc ON pc.publication_id=p.id
    WHERE o.context_id=$1 AND o.finished_at IS NULL AND p.id=o.publication_id AND
      (o.expires_at<=statement_timestamp() OR sc.halted_reason IS NOT NULL OR NOT b.canonical OR (j.state='DONE' AND pc.availability='AVAILABLE'))`,
    [ctx],
  )
}

export async function finishRetrievalRetry(
  c: PoolClient,
  id: string,
  generation: string,
  batchStatus: string | undefined,
  error: string | null,
) {
  await c.query(
    `UPDATE reader.retrieval_retries SET finished_at=clock_timestamp(),error_code=$3,
    result=CASE WHEN $3::text IS NULL THEN jsonb_strip_nulls(jsonb_build_object('outcome','RETRIEVED','availability','AVAILABLE','batchStatus',$4::text,'generation',generation::text)) END
    WHERE id=$1 AND generation=$2 AND finished_at IS NULL`,
    [id, generation, error, batchStatus ?? null],
  )
}
