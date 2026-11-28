import type { FastifyInstance } from 'fastify'
import { address, bytes32, uint64 } from '@blobbus/protocol'
import type { AdmissionStore } from './admission.js'
import { IntakeError } from './admission.js'
import type { ApiKeyAuth } from './auth.js'
const hex = (value: Buffer) => '0x' + value.toString('hex')

export function eventRoutes(
  app: FastifyInstance,
  store: AdmissionStore,
  auth: ApiKeyAuth,
) {
  for (const content of [false, true]) {
    app.get<{ Params: { id: string } }>(
      '/v1/events/:id' + (content ? '/content' : ''),
      async (req) => {
        const token = req.headers.authorization,
          appId = store.manifest.appId
        await auth.check(token, appId, undefined, 'events:read')
        let id
        try {
          id = bytes32(req.params.id)
        } catch {
          throw new IntakeError(400, 'INVALID_REQUEST')
        }
        const args = [store.contextId, Buffer.from(id.slice(2), 'hex')]
        const {
          rows: [e],
        } = await store.pool.query(
          `SELECT e.sequence,e.previous_event_id,e.schema_id,e.event_type,e.created_at_ms,e.service_class,e.payload_hash,e.first_seen_at,
        l.lane_id,l.producer,l.producer_epoch,l.stream_id,a.blocked_reason,v.verification,v.revision,v.checked_at,v.manifest_version,v.reason_codes,
        q.accepted_at,q.deadline_at,q.policy_version,q.state,
        (SELECT c.id FROM publisher.conflict_evidence c WHERE c.context_id=e.context_id AND c.lane_pk=e.lane_pk AND (a.blocked_reason='CONFLICT' OR c.event_a=e.event_id OR c.event_b=e.event_id) ORDER BY (c.event_a=e.event_id OR c.event_b=e.event_id) DESC,detected_at,id LIMIT 1) conflict_id
        FROM publisher.event_contents e JOIN publisher.lanes l ON e.lane_pk=l.id LEFT JOIN publisher.lane_admission_state a ON a.lane_pk=l.id
        LEFT JOIN publisher.event_validation v ON v.context_id=e.context_id AND v.event_id=e.event_id
        LEFT JOIN publisher.queue_items q ON q.context_id=e.context_id AND q.event_id=e.event_id
        WHERE e.context_id=$1 AND e.event_id=$2`,
          args,
        )
        if (!e) throw new IntakeError(404, 'NOT_FOUND')
        const scope = {
          producer: address(hex(e.producer)),
          producerEpoch: uint64(e.producer_epoch),
          serviceClass: e.service_class,
        }
        try {
          await auth.check(token, appId, scope, 'events:read')
        } catch (error) {
          if (error instanceof IntakeError && error.status === 403)
            throw new IntakeError(404, 'NOT_FOUND')
          throw error
        }
        const meta = {
          ...scope,
          protocolVersion: 1,
          chainId: String(store.manifest.domain.chainId),
          registry: store.manifest.domain.verifyingContract,
          appId,
          streamId: hex(e.stream_id),
          sequence: e.sequence,
          previousEventId: hex(e.previous_event_id),
          schemaId: hex(e.schema_id),
          eventType: Number(e.event_type),
          createdAtMs: e.created_at_ms,
        }
        const base = {
          eventId: id,
          laneId: hex(e.lane_id),
          metadata: meta,
          payloadHash: hex(e.payload_hash),
          verification: e.verification ?? 'UNVERIFIED',
          validationRevision: e.revision ?? '0',
        }
        if (content) {
          await auth.check(token, appId, scope, 'payload:read')
          const {
            rows: [raw],
          } = await store.pool.query(
            `SELECT e.payload,s.signature,s.signature_hash FROM publisher.event_contents e JOIN publisher.event_signatures s USING(context_id,event_id)
          WHERE e.context_id=$1 AND e.event_id=$2 ORDER BY checked_at,id LIMIT 1`,
            args,
          )
          if (!raw) throw new IntakeError(404, 'NOT_FOUND')
          return {
            ...base,
            payload: hex(raw.payload),
            signature: hex(raw.signature),
            signatureHash: hex(raw.signature_hash),
          }
        }
        const { rows } = await store.pool.query(
          `SELECT signature_hash,crypto_result,count(*) OVER () AS total FROM publisher.event_signatures WHERE context_id=$1 AND event_id=$2 ORDER BY checked_at,id LIMIT 20`,
          args,
        )
        let contentUrl
        try {
          await auth.check(token, appId, scope, 'payload:read')
          contentUrl = '/v1/events/' + id + '/content'
        } catch (error) {
          if (!(error instanceof IntakeError && error.status === 403))
            throw error
        }
        return {
          ...base,
          contentUrl,
          deadlineExceeded: e.deadline_at
            ? Date.now() > e.deadline_at.getTime()
            : undefined,
          manifestVersion: e.manifest_version ?? store.manifest.manifestVersion,
          verifierVersion: 'BB-1',
          reasonCodes: e.reason_codes ?? [],
          occurrences: [],
          occurrencesTruncated: false,
          contentAvailable: rows.length > 0,
          signatureEvidence: rows.map((r) => ({
            signatureHash: hex(r.signature_hash),
            cryptoResult: r.crypto_result,
          })),
          signatureEvidenceCount: rows[0]?.total ?? '0',
          signatureEvidenceTruncated: BigInt(rows[0]?.total ?? 0) > 20n,
          readyForDelivery: false,
          blockingReasons: e.blocked_reason
            ? [e.blocked_reason]
            : ['NO_FINALIZED_OCCURRENCE'],
          firstSeenAt: e.first_seen_at.toISOString(),
          updatedAt: (e.checked_at ?? e.first_seen_at).toISOString(),
          conflictId: e.conflict_id ?? undefined,
          admissionState:
            e.state && e.blocked_reason === 'CONFLICT'
              ? 'BLOCKED'
              : (e.state ?? undefined),
          acceptedAt: e.accepted_at?.toISOString(),
          deadlineAt: e.deadline_at?.toISOString(),
          policyVersion: e.policy_version ?? undefined,
        }
      },
    )
  }
}
