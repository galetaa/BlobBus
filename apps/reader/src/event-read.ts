import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { checkApiGrant } from '@blobbus/db/api-grant'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'
const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
export function readerEventRoutes(
  api: FastifyInstance,
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
) {
  for (const content of [false, true]) {
    api.get('/v1/events/:id' + (content ? '/content' : ''), async (r) => {
      const id = z.strictObject({ id: hash }).parse(r.params).id
      const query = (
        content
          ? z.strictObject({ signatureHash: hash.optional() })
          : z.strictObject({})
      ).parse(r.query)
      const header = r.headers.authorization
      const coarse = await checkApiGrant(
        auth,
        header,
        appId,
        undefined,
        'events:read',
      )
      if (coarse.error) throw new Error(coarse.error)
      return inTransaction(db, async (c) => {
        await c.query(
          'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
        )
        const args = [ctx, dbBytes(id)]
        const row = (
          await c.query(
            `SELECT e.event_type,e.previous_event_id,e.schema_id,e.sequence,e.created_at_ms,e.payload_hash,octet_length(e.payload) payload_bytes,e.first_seen_at,e.service_class,
      l.lane_id,l.producer,l.producer_epoch,l.stream_id,x.chain_id,x.registry,v.verification,v.revision,v.manifest_version,v.reason_codes,v.checked_at,
      v.schema_result,v.authorization_result,e.lane_pk,sc.halted_reason,lp.finalized_sequence, lp.conflict_at,
      EXISTS(SELECT 1 FROM reader.projection_work w WHERE w.lane_pk=l.id) dirty,
      (SELECT id FROM reader.conflict_evidence ce WHERE ce.lane_pk=l.id AND ce.sequence<=e.sequence ORDER BY ce.sequence,ce.id LIMIT 1) conflict_id
      FROM reader.event_contents e JOIN reader.lanes l ON l.id=e.lane_pk JOIN reader.contexts x ON x.id=e.context_id
      JOIN reader.scan_cursors sc ON sc.context_id=x.id LEFT JOIN reader.event_validation v ON v.context_id=e.context_id AND v.event_id=e.event_id
      LEFT JOIN reader.lane_projections lp ON lp.lane_pk=l.id WHERE e.context_id=$1 AND e.event_id=$2`,
            args,
          )
        ).rows[0]
        if (!row) throw new Error('NOT_FOUND')
        const scope = {
          producer: dbHex(row.producer),
          producerEpoch: String(row.producer_epoch),
          serviceClass: Number(row.service_class),
        }
        const allowed = await checkApiGrant(
          auth,
          header,
          appId,
          scope,
          'events:read',
        )
        if (allowed.error)
          throw new Error(
            allowed.error === 'SCOPE_DENIED' ? 'NOT_FOUND' : allowed.error,
          )
        const metadata = {
          ...scope,
          protocolVersion: 1,
          chainId: String(row.chain_id),
          registry: dbHex(row.registry),
          appId,
          streamId: dbHex(row.stream_id),
          sequence: String(row.sequence),
          previousEventId: dbHex(row.previous_event_id),
          schemaId: dbHex(row.schema_id),
          eventType: Number(row.event_type),
          createdAtMs: String(row.created_at_ms),
        }
        const base = {
          eventId: id,
          laneId: dbHex(row.lane_id),
          metadata,
          payloadHash: dbHex(row.payload_hash),
          verification: String(row.verification ?? 'UNVERIFIED'),
          validationRevision: String(row.revision ?? 0),
        }
        if (content) {
          const permit = await checkApiGrant(
            auth,
            header,
            appId,
            scope,
            'payload:read',
          )
          if (permit.error) throw new Error(permit.error)
          const filter =
            'signatureHash' in query
              ? hash.optional().parse(query.signatureHash)
              : undefined
          const record = (
            await c.query(
              `SELECT e.payload,s.signature,s.signature_hash FROM reader.event_contents e JOIN reader.event_signatures s USING(context_id,event_id)
        WHERE e.context_id=$1 AND e.event_id=$2 AND ($3::bytea IS NULL OR s.signature_hash=$3)
        ORDER BY (s.crypto_result='VALID') DESC,s.checked_at,s.id LIMIT 1`,
              [...args, filter ? dbBytes(filter) : null],
            )
          ).rows[0]
          if (!record) throw new Error('NOT_FOUND')
          return {
            ...base,
            payload: dbHex(record.payload),
            signature: dbHex(record.signature),
            signatureHash: dbHex(record.signature_hash),
            requestId: r.id,
          }
        }
        const sigs = (
          await c.query(
            `SELECT signature_hash,crypto_result,verifier_version,count(*) OVER() total FROM reader.event_signatures
      WHERE context_id=$1 AND event_id=$2 ORDER BY checked_at,id LIMIT 20`,
            args,
          )
        ).rows
        const occurrences = (
          await c.query(
            `SELECT p.id,p.transport,p.tx_hash,p.block_hash,p.log_index,p.publisher,p.first_seen_at,b.number,b.canonical,b.finalized,
      pc.availability,o.record_index,anchor.number anchor_number,anchor.block_hash anchor_hash,anchor.source_id,anchor.observed_at
      FROM reader.event_occurrences o JOIN reader.publications p ON p.id=o.publication_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      JOIN reader.publication_contents pc ON pc.publication_id=p.id LEFT JOIN LATERAL(SELECT * FROM reader.finality_anchors a WHERE a.context_id=p.context_id
        AND b.canonical AND b.finalized AND a.number>=b.number ORDER BY a.number LIMIT 1) anchor ON true
      WHERE o.context_id=$1 AND o.event_id=$2 ORDER BY b.number,p.log_index,o.record_index,p.id LIMIT 21`,
            args,
          )
        ).rows
        const proof = (
          await c.query(
            `SELECT coalesce(bool_or(b.canonical AND b.finalized),false) finalized,
      coalesce(bool_or(b.canonical AND b.finalized AND pc.availability='AVAILABLE' AND pc.structure_status IN ('VALID','PARTIALLY_VALID') AND o.authentic_authorized AND o.record_result='VALID'),false) eligible,
      max(greatest(p.first_seen_at,pc.verified_at)) updated FROM reader.event_occurrences o JOIN reader.publications p ON p.id=o.publication_id
      JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash JOIN reader.publication_contents pc ON pc.publication_id=p.id
      WHERE o.context_id=$1 AND o.event_id=$2`,
            args,
          )
        ).rows[0]
        const blockingReasons = []
        if (row.halted_reason) blockingReasons.push('READER_HALTED')
        if (row.conflict_id) blockingReasons.push('CONFLICT')
        if (base.verification !== 'VALID')
          blockingReasons.push(base.verification)
        if (row.authorization_result !== 'AUTHORIZED')
          blockingReasons.push('UNAUTHORIZED')
        if (!proof.finalized) blockingReasons.push('NOT_FINALIZED')
        if (!proof.eligible) blockingReasons.push('NO_VERIFIED_OCCURRENCE')
        if (
          row.dirty ||
          row.finalized_sequence === null ||
          BigInt(row.finalized_sequence) < BigInt(row.sequence)
        )
          blockingReasons.push('PREFIX_PENDING')
        return {
          ...base,
          verifierVersion: String(sigs[0]?.verifier_version ?? 'BB-1'),
          manifestVersion: Number(row.manifest_version ?? 1),
          reasonCodes: row.reason_codes ?? [],
          ...(row.schema_result ? { schemaResult: row.schema_result } : {}),
          ...(row.authorization_result
            ? { authorizationResult: row.authorization_result }
            : {}),
          contentAvailable: sigs.length > 0,
          payloadBytes: Number(row.payload_bytes),
          readyForDelivery: blockingReasons.length === 0,
          blockingReasons,
          firstSeenAt: row.first_seen_at.toISOString(),
          updatedAt: new Date(
            Math.max(
              row.first_seen_at.getTime(),
              row.checked_at?.getTime() ?? 0,
              proof.updated?.getTime() ?? 0,
            ),
          ).toISOString(),
          ...(row.conflict_id ? { conflictId: row.conflict_id } : {}),
          signatureEvidence: sigs.map((s) => ({
            signatureHash: dbHex(s.signature_hash),
            cryptoResult: s.crypto_result,
          })),
          signatureEvidenceCount: String(sigs[0]?.total ?? 0),
          signatureEvidenceTruncated: Number(sigs[0]?.total ?? 0) > 20,
          occurrencesTruncated: occurrences.length > 20,
          occurrences: occurrences
            .slice(0, 20)
            .map((o) => ({
              publicationId: o.id,
              recordIndex: o.record_index,
              transport: o.transport,
              transactionHash: dbHex(o.tx_hash),
              blockHash: dbHex(o.block_hash),
              blockNumber: String(o.number),
              logIndex: Number(o.log_index),
              chainState: !o.canonical
                ? 'ORPHANED'
                : o.finalized
                  ? 'FINALIZED'
                  : 'INCLUDED',
              availability: o.availability,
              publisher: dbHex(o.publisher),
              observedAt: o.first_seen_at.toISOString(),
              ...(o.anchor_hash
                ? {
                    finalizedAt: o.observed_at.toISOString(),
                    finalityAnchor: {
                      blockHash: dbHex(o.anchor_hash),
                      blockNumber: String(o.anchor_number),
                      sourceId: o.source_id,
                    },
                  }
                : {}),
            })),
          requestId: r.id,
        }
      })
    })
  }
}
