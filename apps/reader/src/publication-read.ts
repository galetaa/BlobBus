import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  readerPublication,
  retrievalIssues,
  retrievalReason,
  type retrievalSource,
} from '@blobbus/config/reader-view'
import { checkApiGrant } from '@blobbus/db/api-grant'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'
import { eventReadScope } from './event-search.js'

function reason(value: string | null) {
  return value
    ? (retrievalReason.safeParse(value).data ?? 'RETRIEVAL_ERROR')
    : undefined
}

export function publicationReadRoute(
  api: FastifyInstance,
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
  sources: readonly z.infer<typeof retrievalSource>[] = [],
) {
  api.get('/v1/control/retrieval-issues', async (req) => {
    z.strictObject({}).parse(req.query)
    const grant = await checkApiGrant(
      auth,
      req.headers.authorization,
      appId,
      undefined,
      'events:read',
    )
    if (grant.error) throw new Error(grant.error)
    const { rows } = await db.query(
      `SELECT x.chain_id,x.registry,i.* FROM reader.contexts x LEFT JOIN LATERAL (
        SELECT p.id,p.transport,p.tx_hash,p.direct_call,b.number,p.log_index,
          b.finalized,pc.availability,j.last_reason,a.state AS archive_state,a.last_reason AS archive_reason FROM reader.retrieval_jobs j JOIN reader.publications p ON p.id=j.publication_id
          JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
          JOIN reader.publication_contents pc ON pc.publication_id=p.id
          LEFT JOIN reader.archive_jobs a ON a.content_id=p.id AND a.context_id=x.id
          WHERE p.context_id=x.id AND b.canonical AND (pc.availability IN ('UNAVAILABLE','CORRUPT') OR j.state='UNSUPPORTED' OR a.state='RETRY')
          ORDER BY b.number DESC,p.log_index DESC,p.id LIMIT 51) i ON true WHERE x.id=$1 AND x.app_id=$2
          ORDER BY i.number DESC,i.log_index DESC,i.id`,
      [ctx, dbBytes(appId)],
    )
    const ctxRow = rows[0]
    if (!ctxRow) throw new Error('NOT_FOUND')
    const issues = ctxRow.id ? rows : []
    return retrievalIssues.parse({
      requestId: req.id,
      appId,
      chainId: ctxRow.chain_id,
      registry: dbHex(ctxRow.registry),
      hasMore: issues.length > 50,
      items: issues.slice(0, 50).map((i) => ({
        publicationId: i.id,
        transport: i.transport,
        transactionHash: dbHex(i.tx_hash),
        directCall: i.direct_call,
        blockNumber: i.number,
        chainState: i.finalized ? 'FINALIZED' : 'INCLUDED',
        availability: i.availability,
        reason: reason(i.last_reason ?? i.archive_reason),
        archiveState: i.archive_state ?? undefined,
      })),
    })
  })
  api.get('/v1/publications/:id', async (req) => {
    const id = z
      .strictObject({ id: z.uuid() })
      .parse(req.params)
      .id.toLowerCase()
    z.strictObject({}).parse(req.query)
    const principal = await checkApiGrant(
      auth,
      req.headers.authorization,
      appId,
      undefined,
      'events:read',
    )
    if (principal.error) throw new Error(principal.error)
    const scope = await eventReadScope(auth, principal.id, appId)
    return inTransaction(db, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const {
        rows: [p],
      } = await c.query(
        `SELECT p.id,p.chain_id,x.registry,p.tx_hash,p.transaction_index,p.log_index,p.block_hash,p.transport,p.publisher,p.direct_call,p.first_seen_at,
        sc.halted_reason,b.number,b.canonical,b.finalized,pc.availability,pc.structure_status,pc.batch_hash,pc.verified_at,
        j.state,j.generation,j.next_attempt_at,j.last_reason,p.advertised->>'versionedHash' AS announced,
        pc.verification_evidence->>'versionedHash' AS bound_hash,pc.verification_evidence->>'commitment' AS commitment,
        pc.verification_evidence->>'slot' AS slot,pc.verification_evidence->>'blockBlobIndex' AS blob_index,
        a.state AS archive_state,a.attempts AS archive_attempts,a.last_reason AS archive_reason,
        a.object_sha256 AS archive_sha,a.verified_at AS archive_time,
        (SELECT o.id FROM reader.retrieval_retries o WHERE o.publication_id=p.id ORDER BY o.submitted_at DESC,o.id DESC LIMIT 1) AS last_operation
        FROM reader.publications p JOIN reader.contexts x ON x.id=p.context_id
        JOIN reader.scan_cursors sc ON sc.context_id=p.context_id
        JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        JOIN reader.publication_contents pc ON pc.publication_id=p.id
        LEFT JOIN reader.retrieval_jobs j ON j.publication_id=p.id
        LEFT JOIN reader.archive_jobs a ON a.content_id=p.id AND a.context_id=x.id
        WHERE p.context_id=$1 AND p.id=$2 AND x.app_id=$3`,
        [ctx, id, dbBytes(appId)],
      )
      if (!p) throw new Error('NOT_FOUND')
      // Registry and block metadata belong to the app. Individual identities
      // require a grant for the producer, epoch and service class of each record.
      const { rows: records } = await c.query(
        `SELECT o.record_index,o.event_id,o.record_result,o.authentic_authorized,l.lane_id,e.sequence
        FROM reader.event_occurrences o JOIN reader.event_contents e USING(context_id,event_id)
        JOIN reader.lanes l ON l.id=e.lane_pk AND l.context_id=e.context_id
        JOIN jsonb_to_recordset($3::jsonb) g(producer text,epoch numeric,class integer)
          ON l.producer=decode(g.producer,'hex') AND l.producer_epoch=g.epoch AND e.service_class=g.class
        WHERE o.context_id=$1 AND o.publication_id=$2 ORDER BY o.record_index`,
        [ctx, id, scope.grants],
      )
      const cp =
        p.transport === 'CHECKPOINT'
          ? (
              await c.query(
                `SELECT co.checkpoint_id,cc.authorized FROM reader.checkpoint_occurrences co
        JOIN reader.checkpoint_contents cc USING(context_id,checkpoint_id) JOIN reader.lanes l ON l.id=cc.lane_pk
        WHERE co.context_id=$1 AND co.publication_id=$2 AND EXISTS(SELECT 1 FROM jsonb_to_recordset($3::jsonb) g(producer text,epoch numeric)
          WHERE l.producer=decode(g.producer,'hex') AND l.producer_epoch=g.epoch)`,
                [ctx, id, scope.grants],
              )
            ).rows[0]
          : undefined
      const { rows: observations } = await c.query(
        `SELECT o.generation,o.source_order,o.source_id,o.outcome,o.reason,o.observed_at,o.observed_sha256,o.quarantine_id,q.kind
        FROM reader.retrieval_observations o LEFT JOIN reader.quarantine_objects q ON q.id=o.quarantine_id
        WHERE o.publication_id=$1 ORDER BY generation DESC,source_order DESC LIMIT 21`,
        [id],
      )
      return readerPublication.parse({
        publicationId: id,
        chainId: p.chain_id,
        appId,
        registry: dbHex(p.registry),
        publisher: dbHex(p.publisher),
        transport: p.transport,
        transactionHash: dbHex(p.tx_hash),
        transactionIndex: p.transaction_index,
        logIndex: p.log_index,
        blockHash: dbHex(p.block_hash),
        blockNumber: p.number,
        directCall: p.direct_call,
        observedAt: p.first_seen_at.toISOString(),
        chainState: p.canonical
          ? p.finalized
            ? 'FINALIZED'
            : 'INCLUDED'
          : 'ORPHANED',
        availability: p.availability,
        verificationPending:
          p.transport === 'CHECKPOINT' ? !p.verified_at : !p.structure_status,
        verifiedAt: p.verified_at?.toISOString(),
        batchHash: p.batch_hash ? dbHex(p.batch_hash) : undefined,
        batchStatus: p.structure_status ?? undefined,
        lastOperationId: p.last_operation ?? undefined,
        retrySources:
          sources.length &&
          !p.halted_reason &&
          p.direct_call &&
          p.canonical &&
          ['UNAVAILABLE', 'CORRUPT'].includes(p.availability)
            ? sources.filter((s) => p.transport === 'BLOB' || s === 'network')
            : undefined,
        announcedVersionedHash:
          p.transport === 'BLOB' ? (p.announced ?? undefined) : undefined,
        verifiedKzg:
          p.transport === 'BLOB' &&
          p.verified_at &&
          p.bound_hash &&
          p.bound_hash === p.announced &&
          p.commitment
            ? {
                versionedHash: p.bound_hash,
                commitment: p.commitment,
                slot: p.slot ?? undefined,
                blockBlobIndex: p.blob_index ?? undefined,
              }
            : undefined,
        archiveCopy: p.archive_state
          ? {
              state: p.archive_state,
              attempts: p.archive_attempts,
              reason: reason(p.archive_reason),
              objectSha256: p.archive_sha?.toString('hex'),
              verifiedAt: p.archive_time?.toISOString(),
            }
          : undefined,
        checkpointId: cp && dbHex(cp.checkpoint_id),
        checkpointAuthorization:
          cp && (cp.authorized ? 'AUTHORIZED' : 'UNAUTHORIZED'),
        records: records.map((r) => ({
          recordIndex: r.record_index,
          eventId: dbHex(r.event_id),
          laneId: dbHex(r.lane_id),
          sequence: r.sequence,
          result: r.record_result,
          authenticAuthorized: r.authentic_authorized,
        })),
        retrieval: p.state
          ? {
              state: p.state,
              generation: p.generation,
              reason: reason(p.last_reason),
              nextAttemptAt:
                p.state === 'RETRY' || p.state === 'PENDING'
                  ? p.next_attempt_at.toISOString()
                  : undefined,
            }
          : undefined,
        observationsTruncated: observations.length > 20,
        observations: observations.slice(0, 20).map((o) => ({
          generation: o.generation,
          quarantine: o.quarantine_id
            ? { id: o.quarantine_id, kind: o.kind }
            : undefined,
          sourceOrder: o.source_order,
          source: ['archive/s3', 'archive/secondary'].includes(o.source_id)
            ? o.source_id
            : 'network',
          sourceId: /^[A-Za-z0-9_.-]{1,96}$/.test(o.source_id)
            ? o.source_id
            : undefined,
          outcome: o.outcome,
          observedAt: o.observed_at.toISOString(),
          reason: reason(o.reason),
          sha256: o.observed_sha256?.toString('hex'),
        })),
        requestId: req.id,
      })
    })
  })
}
