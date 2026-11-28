import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { Pool } from 'pg'
import {
  cloudTransaction,
  type CloudIdentity,
  type CloudInstallation,
} from '@blobbus/db/cloud'
import { inTransaction } from '@blobbus/db/transaction'
import { AuthError } from './password.js'

export const newMember = z.strictObject({
  localUserId: z.uuid(),
  reason: z
    .string()
    .min(1)
    .max(500)
    .refine((s) => s.trim().length > 0),
})
export class CloudMembers {
  constructor(
    readonly local: Pool,
    readonly remote: Pool,
    readonly installation: CloudInstallation,
    private readonly digestKey: Buffer,
  ) {}
  async add(
    actor: CloudIdentity,
    workspace: string,
    key: string,
    body: z.infer<typeof newMember>,
  ) {
    if (
      actor.role !== 'owner' ||
      !this.installation.moderationWorkspaceIds.includes(workspace)
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    const installation = this.installation.id,
      target = body.localUserId
    const digest = createHmac('sha256', this.digestKey)
      .update(
        JSON.stringify([
          'MEMBERSHIP_PROVISION',
          installation,
          workspace,
          target,
          body.reason,
        ]),
      )
      .digest()
    const command = await inTransaction(this.local, async (c) => {
      const user = (
        await c.query(
          "SELECT display_name FROM control.users WHERE id=$1 AND status='ACTIVE' AND EXISTS(SELECT 1 FROM unnest(app_ids) app WHERE app=ANY($2::bytea[]))",
          [
            target,
            this.installation.appIds
              .filter((id) => actor.appIds.includes(id))
              .map((id) => Buffer.from(id.slice(2), 'hex')),
          ],
        )
      ).rows[0]
      if (!user) throw new AuthError(404, 'USER_NOT_FOUND')
      await c.query(
        `INSERT INTO control.cloud_provisioning(actor_id,target_id,installation_id,workspace_id,idempotency_key,request_digest,state) VALUES($1,$2,$3,$4,$5,$6,'PENDING') ON CONFLICT(actor_id,idempotency_key) DO NOTHING`,
        [actor.userId, target, installation, workspace, key, digest],
      )
      const row = (
        await c.query(
          'SELECT id,request_digest FROM control.cloud_provisioning WHERE actor_id=$1 AND idempotency_key=$2',
          [actor.userId, key],
        )
      ).rows[0]
      if (!timingSafeEqual(row.request_digest, digest))
        throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
      return { id: row.id, displayName: user.display_name }
    })
    let result
    try {
      result = await cloudTransaction(
        this.remote,
        this.installation,
        actor,
        workspace,
        async (c) => {
          await c.query(
            'SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',
            [actor.userId, key],
          )
          const old = (
            await c.query(
              'SELECT * FROM bb_cloud.operation_receipts WHERE idempotency_key=$1 AND actor_id=$2',
              [key, actor.userId],
            )
          ).rows[0]
          if (old) {
            if (!timingSafeEqual(old.request_hash, digest))
              throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
            return {
              operationId: String(old.operation_id),
              resourceId: target,
              provisioningStatus: 'APPLIED',
            }
          }
          await c.query(
            "INSERT INTO bb_cloud.memberships(installation_id,workspace_id,local_user_id,status) VALUES($1,$2,$3,'ACTIVE') ON CONFLICT(workspace_id,local_user_id) DO UPDATE SET status='ACTIVE'",
            [installation, workspace, target],
          )
          await c.query(
            "INSERT INTO bb_cloud.profiles(workspace_id,local_user_id,display_name,locale,timezone) VALUES($1,$2,$3,'ru','UTC') ON CONFLICT DO NOTHING",
            [workspace, target, command.displayName],
          )
          const op = command.id
          await c.query(
            `INSERT INTO bb_cloud.operation_receipts(operation_id,installation_id,workspace_id,actor_id,idempotency_key,request_hash,kind,resource_id,outcome,original_http_status) VALUES($1,$2,$3,$4,$5,$6,'MEMBERSHIP_PROVISION',$7,'APPLIED',200)`,
            [op, installation, workspace, actor.userId, key, digest, target],
          )
          await c.query(
            `INSERT INTO bb_cloud.audit(id,installation_id,workspace_id,actor_id,operation,resource_id,summary_hash) VALUES($1,$2,$3,$4,'MEMBERSHIP_PROVISION',$5,$6)`,
            [
              randomUUID(),
              installation,
              workspace,
              actor.userId,
              target,
              digest,
            ],
          )
          return {
            operationId: op,
            resourceId: target,
            provisioningStatus: 'APPLIED',
          }
        },
        'provision',
      )
    } catch (e) {
      const unknown =
        e instanceof Error && e.message === 'COMMIT_OUTCOME_UNKNOWN'
      await this.local.query(
        "UPDATE control.cloud_provisioning SET state=$2,updated_at=clock_timestamp() WHERE id=$1 AND state<>'APPLIED'",
        [command.id, unknown ? 'PENDING' : 'FAILED'],
      )
      if (e instanceof AuthError || unknown) throw e
      if (e instanceof Error && e.message === 'WORKSPACE_NOT_FOUND')
        throw new AuthError(404, 'WORKSPACE_NOT_FOUND')
      throw new AuthError(503, 'CLOUD_PROVISION_FAILED')
    }
    await this.local.query(
      "UPDATE control.cloud_provisioning SET state='APPLIED',remote_operation_id=$2,updated_at=clock_timestamp() WHERE id=$1",
      [command.id, result.operationId],
    )
    return result
  }
}
