import { z } from 'zod'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { checkApiGrant } from '@blobbus/db/api-grant'
import { inTransaction, dbHex, dbBytes } from '@blobbus/db/transaction'
import { checkpointReason } from './checkpoints.js'

function chainState(row: { canonical: boolean; finalized: boolean }) {
  if (!row.canonical) return 'ORPHANED'
  return row.finalized ? 'FINALIZED' : 'INCLUDED'
}
export function checkpointReadRoute(
  api: FastifyInstance,
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
) {
  api.get('/v1/checkpoints/:id', async (req) => {
    const { id } = z
      .strictObject({ id: z.string().regex(/^0x[0-9a-f]{64}$/) })
      .parse(req.params)
    z.strictObject({}).parse(req.query)
    const bearer = req.headers.authorization
    const coarse = await checkApiGrant(
      auth,
      bearer,
      appId,
      undefined,
      'events:read',
    )
    if (coarse.error) throw new Error(coarse.error)
    return inTransaction(db, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const args = [ctx, dbBytes(id)]
      const cp = (
        await c.query(
          `SELECT cp.*,l.producer,l.producer_epoch,l.stream_id,l.lane_id,x.chain_id,x.registry,${checkpointReason} AS reason
        FROM reader.checkpoint_status cp JOIN reader.lanes l ON l.id=cp.lane_pk JOIN reader.contexts x ON x.id=cp.context_id
        WHERE cp.context_id=$1 AND cp.checkpoint_id=$2`,
          args,
        )
      ).rows[0]
      if (!cp) throw new Error('NOT_FOUND')
      const scope = {
        producer: dbHex(cp.producer),
        producerEpoch: String(cp.producer_epoch),
        streamId: dbHex(cp.stream_id),
      }
      const allowed = await checkApiGrant(
        auth,
        bearer,
        appId,
        scope,
        'checkpoint-evidence',
      )
      if (allowed.error)
        throw new Error(
          allowed.error === 'SCOPE_DENIED' ? 'NOT_FOUND' : allowed.error,
        )
      const rows = (
        await c.query(
          `SELECT p.id,p.tx_hash,p.block_hash,p.log_index,p.publisher,b.number,b.canonical,b.finalized
        FROM reader.checkpoint_occurrences o JOIN reader.publications p ON p.id=o.publication_id
        JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        WHERE o.context_id=$1 AND o.checkpoint_id=$2 ORDER BY b.number DESC,p.log_index DESC,p.id LIMIT 21`,
          args,
        )
      ).rows
      // Sentinel is numeric, so the maximal uint64 bound is safe. Only visit stored
      // positions beyond the verified prefix, never expand a sequence range into rows.
      const gaps =
        cp.verified_through === cp.last_sequence
          ? []
          : (
              await c.query(
                `SELECT before+1 AS first,pos-1 AS last FROM (
        SELECT pos,lag(pos,1,$2::numeric) OVER(ORDER BY pos) AS before FROM (
          SELECT sequence AS pos FROM reader.lane_positions WHERE lane_pk=$1 AND sequence>$2 AND sequence<=$3
          UNION ALL SELECT $3::numeric+1
        ) positions
      ) ordered WHERE pos-before>1 ORDER BY pos LIMIT 21`,
                [cp.lane_pk, cp.verified_through, cp.last_sequence],
              )
            ).rows
      return {
        checkpointId: id,
        laneId: dbHex(cp.lane_id),
        statement: {
          protocolVersion: 1,
          chainId: String(cp.chain_id),
          registry: dbHex(cp.registry),
          appId,
          ...scope,
          lastSequence: String(cp.last_sequence),
          lastEventId: dbHex(cp.last_event_id),
          issuedAtMs: String(cp.issued_at_ms),
        },
        authorization: cp.authorized ? 'AUTHORIZED' : 'DENIED',
        evidenceState: cp.evidence_state,
        chainState: chainState({
          canonical: cp.canonical,
          finalized: cp.finalized,
        }),
        verifiedThroughSequence: String(cp.verified_through),
        reasonCodes: [cp.reason],
        missingPositionRanges: gaps
          .slice(0, 20)
          .map((g) => ({
            firstSequence: String(g.first),
            lastSequence: String(g.last),
          })),
        missingPositionRangesTruncated: gaps.length > 20,
        occurrencesTruncated: rows.length > 20,
        occurrences: rows
          .slice(0, 20)
          .map((o) => ({
            publicationId: o.id,
            transactionHash: dbHex(o.tx_hash),
            blockHash: dbHex(o.block_hash),
            blockNumber: String(o.number),
            logIndex: z.number().int().nonnegative().parse(Number(o.log_index)),
            relayer: dbHex(o.publisher),
            chainState: chainState({
              canonical: o.canonical,
              finalized: o.finalized,
            }),
          })),
        requestId: req.id,
      }
    })
  })
}
