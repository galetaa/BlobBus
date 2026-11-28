import { createHash, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import type { PublishEventRequest } from '@blobbus/config'
import { IntakeError } from './admission.js'

export class ApiKeyAuth {
  constructor(readonly pool: Pool) {}
  async check(
    bearer: string | undefined,
    appId: string,
    e?: Pick<
      PublishEventRequest,
      'producer' | 'producerEpoch' | 'serviceClass'
    >,
    action: 'events:publish' | 'events:read' | 'payload:read' | 'protocol' = e
      ? 'events:publish'
      : 'protocol',
  ): Promise<string> {
    const match =
      /^Bearer ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/.exec(
        bearer ?? '',
      )
    if (!match)
      throw new IntakeError(
        401,
        bearer ? 'INVALID_API_KEY' : 'AUTHENTICATION_REQUIRED',
      )
    const id = match[1]!,
      digest = createHash('sha256')
        .update(Buffer.from(match[2]!, 'hex'))
        .digest()
    // The auth pool can read only active key verifiers and grants. Re-evaluate
    // the active view and the grant together on every request.
    const {
      rows: [key],
    } = await this.pool.query(
      `SELECT k.secret_digest,EXISTS(
      SELECT 1 FROM control.principal_grants g WHERE g.principal_id=k.key_id AND g.app_id=$2
      AND (($3::bytea IS NULL AND (($6='protocol' AND g.action IN ('events:publish','events:read')) OR g.action=$6)) OR
           (g.action=$6 AND g.producer=$3 AND g.producer_epoch=$4 AND g.service_class=$5))
    ) AS allowed FROM control.active_intake_keys k WHERE k.key_id=$1`,
      [
        id,
        Buffer.from(appId.slice(2), 'hex'),
        e ? Buffer.from(e.producer.slice(2), 'hex') : null,
        e?.producerEpoch ?? null,
        e?.serviceClass ?? null,
        action,
      ],
    )
    const correct = timingSafeEqual(
      digest,
      key?.secret_digest ?? Buffer.alloc(32),
    )
    if (!correct || !key) throw new IntakeError(401, 'INVALID_API_KEY')
    if (!key.allowed) throw new IntakeError(403, 'SCOPE_DENIED')
    await this.pool.query('SELECT control.mark_key_used($1)', [id])
    return id
  }
}
