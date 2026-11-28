import { timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import { parseApiBearer } from '@blobbus/config/api-key'
export type EventGrant = {
  producer: string
  producerEpoch: string
  serviceClass: number
}
export type LaneGrant = Pick<EventGrant, 'producer' | 'producerEpoch'> & {
  streamId: string
}
export type ApiAction =
  | 'checkpoints:publish'
  | 'checkpoint-evidence'
  | 'events:publish'
  | 'events:read'
  | 'payload:read'
  | 'config:read'
  | 'protocol'
export async function checkApiGrant(
  pool: Pool,
  bearer: string | undefined,
  appId: string,
  scope: EventGrant | LaneGrant | undefined,
  action: ApiAction,
  recordUsage = true,
) {
  const input = parseApiBearer(bearer)
  if (!input)
    return {
      error: bearer ? 'INVALID_API_KEY' : 'AUTHENTICATION_REQUIRED',
    } as const
  const row = (
    await pool.query(
      `SELECT k.secret_digest, (
        EXISTS (
          SELECT 1 FROM control.principal_grants g WHERE g.principal_id=k.key_id AND g.app_id=$2 AND (
            ($6='protocol' AND g.action IN ('events:publish','events:read','config:read'))
            OR ($6='config:read' AND g.action='config:read')
            OR ($6='checkpoint-evidence' AND g.action='events:read' AND g.producer=$3 AND g.producer_epoch=$4)
            OR ($6 IN ('events:read','events:publish','payload:read') AND g.action=$6 AND
              ($3::bytea IS NULL OR (g.producer=$3 AND g.producer_epoch=$4 AND g.service_class=$5)))
          )
        ) OR EXISTS (
          SELECT 1 FROM control.checkpoint_grants cg WHERE cg.principal_id=k.key_id AND cg.app_id=$2 AND (
            $6='protocol' OR ($6='checkpoints:publish' AND cg.producer=$3 AND cg.producer_epoch=$4 AND cg.stream_id=$7)
          )
        )
      ) AS allowed FROM control.active_intake_keys k WHERE k.key_id=$1`,
      [
        input.id,
        Buffer.from(appId.slice(2), 'hex'),
        scope ? Buffer.from(scope.producer.slice(2), 'hex') : null,
        scope?.producerEpoch ?? null,
        scope && 'serviceClass' in scope ? scope.serviceClass : null,
        action,
        scope && 'streamId' in scope
          ? Buffer.from(scope.streamId.slice(2), 'hex')
          : null,
      ],
    )
  ).rows[0]
  if (
    !timingSafeEqual(input.digest, row?.secret_digest ?? Buffer.alloc(32)) ||
    !row
  )
    return { error: 'INVALID_API_KEY' } as const
  if (!row.allowed) return { error: 'SCOPE_DENIED' } as const
  if (recordUsage)
    await pool.query('SELECT control.mark_key_used($1)', [input.id])
  return { id: input.id } as const
}
