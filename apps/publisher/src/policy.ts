import type { Pool, PoolClient } from 'pg'
import type { ApplicationManifest } from '@blobbus/config'
import { uint64 } from '@blobbus/protocol'
import {
  admissionPolicy,
  type AdmissionPolicy,
} from '@blobbus/config/admission-policy'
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
    const root = await c.query(
      'SELECT config_digest FROM publisher.policy_versions WHERE context_id=$1 AND base_version IS NULL',
      [ctx.id],
    )
    if (root.rowCount) {
      if (!digest.equals(root.rows[0].config_digest))
        throw new Error('CONTEXT_MISMATCH')
    } else {
      await c.query(
        `INSERT INTO publisher.policy_versions(context_id,version,config_digest,document,validated_revision,validation_report)
         VALUES($1,$2,$3,$4,1,'{"source":"DEPLOYMENT"}')`,
        [ctx.id, config.policy.version, digest, JSON.stringify(config.policy)],
      )
      await c.query(
        `INSERT INTO publisher.policy_activations(context_id,version,config_digest,reason)
         VALUES($1,$2,$3,'Первичная настройка установки')`,
        [ctx.id, config.policy.version, digest],
      )
    }
    await loadRuntimePolicy(c, String(ctx.id), manifest, config)
    await c.query('COMMIT')
    return String(ctx.id)
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  } finally {
    c.release()
  }
}

// All three digests come from the same statement snapshot. Admission additionally
// holds the counter lock, and the dispatcher rechecks this digest at prepare.
export async function loadRuntimePolicy(
  db: Pool | PoolClient,
  ctx: string,
  manifest: ApplicationManifest,
  deployment: AdmissionPolicy,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT c.policy_version,c.config_digest,c.paused,p.document,b.config_digest AS deployment_digest,
       a.config_digest AS activated_digest,p.base_version,p.validated_revision,a.actor_id,a.reason,a.activated_at
     FROM publisher.admission_counters c
     LEFT JOIN publisher.policy_versions b ON b.context_id=c.context_id AND b.base_version IS NULL
     LEFT JOIN publisher.policy_versions p ON p.context_id=c.context_id AND p.version=c.policy_version
     LEFT JOIN publisher.policy_activations a ON a.context_id=c.context_id AND a.version=c.policy_version
     WHERE c.context_id=$1`,
    [ctx],
  )
  if (!row) throw new Error('CONTEXT_MISMATCH')
  const current = row.config_digest.toString('hex')
  // A migrated store remains operational before the migrator replays provisioning.
  if (
    row.deployment_digest === null &&
    row.document === null &&
    current === deployment.digest &&
    row.policy_version === deployment.policy.version
  ) {
    return {
      ...deployment,
      paused: Boolean(row.paused),
      baseVersion: null,
      revision: '1',
      activatedBy: null,
      activatedAt: undefined,
      reason: undefined,
    }
  }
  if (
    row.deployment_digest?.toString('hex') !== deployment.digest ||
    row.activated_digest?.toString('hex') !== current ||
    !row.document
  )
    throw new Error('CONTEXT_MISMATCH')
  const active = admissionPolicy(manifest, row.document)
  if (active.policy.version !== row.policy_version || active.digest !== current)
    throw new Error('CONTEXT_MISMATCH')
  return {
    ...active,
    paused: Boolean(row.paused),
    baseVersion: row.base_version as number | null,
    revision: String(
      BigInt(row.validated_revision) + (row.base_version === null ? 0n : 1n),
    ),
    activatedBy: row.actor_id as string | null,
    activatedAt: (row.activated_at as Date).toISOString(),
    reason: String(row.reason),
  }
}
