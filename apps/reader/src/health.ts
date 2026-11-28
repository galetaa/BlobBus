import type { Pool } from 'pg'
import type { ApplicationManifest } from '@blobbus/config'
import { verifyStore } from '@blobbus/db/migrations'
import type { Unready } from '@blobbus/observability/health'

export async function readerContext(
  db: Pool,
  ctx: string,
  manifest: ApplicationManifest,
) {
  const result = await db.query<{ halted_reason: string | null }>(
    `SELECT s.halted_reason FROM reader.contexts c JOIN reader.scan_cursors s ON c.id=s.context_id
     WHERE c.id=$1 AND c.chain_id=$2 AND c.registry=$3 AND c.app_id=$4 AND s.manifest_digest=$5`,
    [
      ctx,
      String(manifest.domain.chainId),
      Buffer.from(manifest.domain.verifyingContract.slice(2), 'hex'),
      Buffer.from(manifest.appId.slice(2), 'hex'),
      Buffer.from(manifest.digest, 'hex'),
    ],
  )
  if (!result.rows[0]) return 'CONTEXT_MISMATCH'
  return result.rows[0].halted_reason === null ? undefined : 'SCAN_HALTED'
}

export function readerReadiness(
  db: Pool,
  auth: Pool,
  ctx: string,
  manifest: ApplicationManifest,
  checkSource: () => Promise<void>,
) {
  return async (): Promise<Unready | undefined> => {
    try {
      await verifyStore(db, 'reader')
      const status = await readerContext(db, ctx, manifest)
      if (status) return status
    } catch {
      return 'LOCAL_STORE_UNAVAILABLE'
    }
    try {
      await auth.query('SELECT key_id FROM control.active_intake_keys LIMIT 0')
    } catch {
      return 'AUTH_STORE_UNAVAILABLE'
    }
    try {
      await checkSource()
    } catch {
      return 'CHAIN_SOURCE_UNAVAILABLE'
    }
  }
}
