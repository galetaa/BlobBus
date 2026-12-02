import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { Pool } from 'pg'
import {
  cloudTransaction,
  type CloudIdentity,
  type CloudInstallation,
} from '@blobbus/db/cloud'
import { inTransaction } from '@blobbus/db/transaction'
import { bootstrapWorkspace } from './cloud-bootstrap.js'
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
    private readonly courseworkWorkspace?: string,
  ) {}
  async provisionCourseworkOwner(actor: CloudIdentity & { displayName: string }) {
    const workspaceId = this.courseworkWorkspace
    if (!workspaceId || actor.role !== 'owner' || !this.installation.moderationWorkspaceIds.includes(workspaceId)) return
    const first = await this.local.query("SELECT id FROM control.users WHERE role='owner' ORDER BY created_at,id LIMIT 1")
    if (first.rows[0]?.id !== actor.userId) return
    await bootstrapWorkspace(this.remote, this.installation, actor, {
      workspaceId, name: 'Диспетчерская', idempotencyKey: workspaceId,
    }, this.digestKey)
  }
  async cleanupPage(
    actor: CloudIdentity,
    workspace: string,
    after: string | null,
  ) {
    if (
      actor.role !== 'owner' ||
      !this.installation.moderationWorkspaceIds.includes(workspace)
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (!this.installation.appIds.some((a) => actor.appIds.includes(a)))
      throw new AuthError(403, 'SCOPE_DENIED')
    const { rows } = await this.local.query<{
      id: string
      cloud_membership_epoch: number
    }>(
      `SELECT id,cloud_membership_epoch FROM control.users WHERE cloud_membership_epoch>0 AND ($1::uuid IS NULL OR id>$1)
        ORDER BY id LIMIT 101`,
      [after],
    )
    const page = rows.slice(0, 100)
    const changed = await cloudTransaction(
      this.remote,
      this.installation,
      actor,
      workspace,
      async (c) => {
        const result = await c.query(
          `UPDATE bb_cloud.memberships m SET status='DISABLED',local_epoch=t.epoch
         FROM unnest($3::uuid[],$4::integer[]) t(id,epoch)
         WHERE m.installation_id=$1 AND m.workspace_id=$2 AND m.local_user_id=t.id AND m.local_epoch<t.epoch RETURNING m.local_user_id,m.local_epoch`,
          [
            this.installation.id,
            workspace,
            page.map((r) => r.id),
            page.map((r) => r.cloud_membership_epoch),
          ],
        )
        for (const r of result.rows) {
          const digest = createHmac('sha256', this.digestKey)
            .update(
              JSON.stringify([
                'LOCAL_ACCOUNT_DISABLED',
                this.installation.id,
                workspace,
                r.local_user_id,
                r.local_epoch,
              ]),
            )
            .digest()
          await c.query(
            "INSERT INTO bb_cloud.audit(id,installation_id,workspace_id,actor_id,operation,resource_id,summary_hash) VALUES($1,$2,$3,$4,'MEMBERSHIP_DISABLE',$5,$6)",
            [
              randomUUID(),
              this.installation.id,
              workspace,
              actor.userId,
              r.local_user_id,
              digest,
            ],
          )
        }
        return result.rowCount ?? 0
      },
      'provision',
    )
    return { changed, next: rows.length > 100 ? page[99]!.id : null }
  }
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
          "SELECT display_name,cloud_membership_epoch FROM control.users WHERE id=$1 AND status='ACTIVE' AND EXISTS(SELECT 1 FROM unnest(app_ids) app WHERE app=ANY($2::bytea[]))",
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
        `INSERT INTO control.cloud_provisioning(actor_id,target_id,installation_id,workspace_id,idempotency_key,request_digest,state,target_epoch) VALUES($1,$2,$3,$4,$5,$6,'PENDING',$7) ON CONFLICT(actor_id,idempotency_key) DO NOTHING`,
        [
          actor.userId,
          target,
          installation,
          workspace,
          key,
          digest,
          user.cloud_membership_epoch,
        ],
      )
      const row = (
        await c.query(
          'SELECT id,request_digest,target_epoch FROM control.cloud_provisioning WHERE actor_id=$1 AND idempotency_key=$2',
          [actor.userId, key],
        )
      ).rows[0]
      if (!timingSafeEqual(row.request_digest, digest))
        throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
      if (row.target_epoch !== user.cloud_membership_epoch)
        throw new AuthError(409, 'MEMBERSHIP_EPOCH_CHANGED')
      return {
        id: row.id,
        displayName: user.display_name,
        epoch: row.target_epoch,
      }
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
          const provisioned = await c.query(
            "INSERT INTO bb_cloud.memberships(installation_id,workspace_id,local_user_id,status,local_epoch) VALUES($1,$2,$3,'ACTIVE',$4) ON CONFLICT(workspace_id,local_user_id) DO UPDATE SET status='ACTIVE',local_epoch=excluded.local_epoch WHERE memberships.local_epoch<=excluded.local_epoch",
            [installation, workspace, target, command.epoch],
          )
          if (!provisioned.rowCount)
            throw new AuthError(409, 'MEMBERSHIP_EPOCH_CHANGED')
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
      if (e instanceof Error && e.message === 'CLOUD_SCHEMA_INCOMPATIBLE')
        throw new AuthError(503, e.message)
      throw new AuthError(503, 'CLOUD_PROVISION_FAILED')
    }
    await this.local.query(
      "UPDATE control.cloud_provisioning SET state='APPLIED',remote_operation_id=$2,updated_at=clock_timestamp() WHERE id=$1",
      [command.id, result.operationId],
    )
    return result
  }
}
