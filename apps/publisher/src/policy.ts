import type { Pool } from 'pg'
import type { ApplicationManifest } from '@blobbus/config'
import { uint64 } from '@blobbus/protocol'
import type { AdmissionPolicy } from '@blobbus/config/admission-policy'
export {
  admissionPolicy,
  defaultPolicy,
  type AdmissionPolicy,
} from '@blobbus/config/admission-policy'

// Deployment-time provisioning, using the migration owner. Runtime cannot
// create contexts or replace their pinned configuration.
export async function provisionContext(
  pool: Pool,
  manifest: ApplicationManifest,
  config: AdmissionPolicy,
  startBlock: string,
) {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    await c.query('SET LOCAL ROLE bb_migrator')
    const scope = [
      String(manifest.domain.chainId),
      Buffer.from(manifest.domain.verifyingContract.slice(2), 'hex'),
      Buffer.from(manifest.appId.slice(2), 'hex'),
    ]
    await c.query(
      'INSERT INTO publisher.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES($1,$2,$3,$4,1) ON CONFLICT DO NOTHING',
      [...scope, uint64(startBlock)],
    )
    const {
      rows: [ctx],
    } = await c.query(
      'SELECT id,deployment_start_block FROM publisher.contexts WHERE chain_id=$1 AND registry=$2 AND app_id=$3 FOR UPDATE',
      scope,
    )
    if (ctx.deployment_start_block !== startBlock)
      throw new Error('CONTEXT_MISMATCH')
    await c.query(
      'INSERT INTO publisher.scheduler_state(context_id) VALUES($1) ON CONFLICT DO NOTHING',
      [ctx.id],
    )
    const digest = Buffer.from(config.digest, 'hex')
    await c.query(
      `INSERT INTO publisher.admission_counters(context_id,urgency_tokens,refill_at,config_digest,policy_version)
      VALUES($1,$2,transaction_timestamp(),$3,$4) ON CONFLICT DO NOTHING`,
      [ctx.id, config.policy.globalBurst, digest, config.policy.version],
    )
    const {
      rows: [current],
    } = await c.query(
      'SELECT config_digest FROM publisher.admission_counters WHERE context_id=$1',
      [ctx.id],
    )
    if (!digest.equals(current.config_digest))
      throw new Error('CONTEXT_MISMATCH')
    await c.query('COMMIT')
    return String(ctx.id)
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  } finally {
    c.release()
  }
}
