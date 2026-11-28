import type { Pool } from 'pg'
import { timingSafeEqual } from 'node:crypto'
import { parseApiBearer } from '@blobbus/config/api-key'
import { dbBytes } from '@blobbus/db/transaction'

export async function authorizeSubscription(
  pool: Pool,
  bearer: string | undefined,
  appId: string,
  sub: string,
  access: 'consume' | 'read',
) {
  if (!bearer) throw new Error('AUTHENTICATION_REQUIRED')
  const key = parseApiBearer(bearer)
  if (!key) throw new Error('INVALID_API_KEY')
  const { id, digest } = key
  const grants =
    access === 'consume'
      ? ['deliveries:consume', 'payload:read']
      : ['deliveries:read']
  const {
    rows: [row],
  } = await pool.query(
    `SELECT k.secret_digest,(SELECT count(*)=cardinality($4::text[]) FROM control.delivery_grants g
    WHERE g.principal_id=k.key_id AND g.app_id=$2 AND g.subscription_id=$3 AND g.action=ANY($4::text[])) allowed
    FROM control.active_intake_keys k WHERE k.key_id=$1`,
    [id, dbBytes(appId), sub, grants],
  )
  if (!timingSafeEqual(digest, row?.secret_digest ?? Buffer.alloc(32)) || !row)
    throw new Error('INVALID_API_KEY')
  if (!row.allowed) throw new Error('SCOPE_DENIED')
  return id
}
