import type { Pool } from 'pg'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  cloudTransaction,
  type CloudIdentity,
  type CloudInstallation,
} from '@blobbus/db/cloud'

const bootstrap = z.strictObject({
  workspaceId: z.uuid(),
  idempotencyKey: z.uuid(),
  name: z.string().refine((s) => s.trim().length > 0 && [...s].length <= 120),
})
export async function bootstrapWorkspace(
  pool: Pool,
  installation: CloudInstallation,
  actor: CloudIdentity & { displayName: string },
  input: unknown,
  digestKey: Buffer,
) {
  const cmd = bootstrap.parse(input),
    w = cmd.workspaceId
  const apps = installation.appIds
    .filter((id) => actor.appIds.includes(id))
    .sort()
  const digest = createHmac('sha256', digestKey)
    .update(
      JSON.stringify([
        'WORKSPACE_BOOTSTRAP',
        installation.id,
        w,
        actor.userId,
        cmd.name,
        apps,
      ]),
    )
    .digest()
  return cloudTransaction(
    pool,
    installation,
    actor,
    w,
    async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        actor.userId,
        cmd.idempotencyKey,
      ])
      const old = (
        await c.query(
          'SELECT operation_id,request_hash FROM bb_cloud.operation_receipts WHERE actor_id=$1 AND idempotency_key=$2',
          [actor.userId, cmd.idempotencyKey],
        )
      ).rows[0]
      if (old) {
        if (!timingSafeEqual(old.request_hash, digest))
          throw new Error('IDEMPOTENCY_KEY_MISMATCH')
        return { workspaceId: w, operationId: String(old.operation_id) }
      }
      const created = await c.query(
        'INSERT INTO bb_cloud.workspaces(id,installation_id,name) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [w, installation.id, cmd.name],
      )
      if (!created.rowCount) throw new Error('WORKSPACE_EXISTS')
      for (const id of apps)
        await c.query(
          'INSERT INTO bb_cloud.workspace_apps(installation_id,workspace_id,app_id) VALUES($1,$2,$3)',
          [installation.id, w, Buffer.from(id.slice(2), 'hex')],
        )
      await c.query(
        "INSERT INTO bb_cloud.memberships(installation_id,workspace_id,local_user_id,status,local_epoch) VALUES($1,$2,$3,'ACTIVE',$4)",
        [installation.id, w, actor.userId, actor.membershipEpoch ?? 0],
      )
      await c.query(
        "INSERT INTO bb_cloud.profiles(workspace_id,local_user_id,display_name,locale,timezone) VALUES($1,$2,$3,'ru','UTC')",
        [w, actor.userId, actor.displayName],
      )
      const op = randomUUID()
      await c.query(
        "INSERT INTO bb_cloud.operation_receipts(operation_id,installation_id,workspace_id,actor_id,idempotency_key,request_hash,kind,resource_id,outcome,original_http_status) VALUES($1,$2,$3,$4,$5,$6,'WORKSPACE_BOOTSTRAP',$3,'APPLIED',201)",
        [op, installation.id, w, actor.userId, cmd.idempotencyKey, digest],
      )
      await c.query(
        "INSERT INTO bb_cloud.audit(id,installation_id,workspace_id,actor_id,operation,resource_id,summary_hash) VALUES($1,$2,$3,$4,'WORKSPACE_BOOTSTRAP',$3,$5)",
        [randomUUID(), installation.id, w, actor.userId, digest],
      )
      return { workspaceId: w, operationId: op }
    },
    'bootstrap',
  )
}
