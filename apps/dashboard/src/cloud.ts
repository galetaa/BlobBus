import { CloudPage, pageQuery, updatedTime } from './cloud-page.js'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  cloudTransaction,
  type CloudIdentity,
  type CloudInstallation,
} from '@blobbus/db/cloud'
import { AuthError } from './password.js'
import { cloudReceipt } from './cloud-receipts.js'

export const revision = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .refine((v) => BigInt(v) <= 2147483647n)
const timezone = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => {
    if (!/^[A-Za-z][A-Za-z_0-9+/-]*$/.test(v)) return false
    try {
      new Intl.DateTimeFormat('en', { timeZone: v })
      return true
    } catch {
      return false
    }
  })
export const profilePatch = z.strictObject({
  expectedRevision: revision,
  displayName: z
    .string()
    .refine(
      (s) =>
        s.trim().length > 0 && [...s].length <= 120 && !s.includes('\u0000'),
    ),
  locale: z.enum(['ru', 'en']),
  timezone,
})
export class WorkspaceCloud {
  constructor(
    readonly db: Pool,
    readonly installation: CloudInstallation,
    private readonly digestKey: Buffer,
  ) {}
  metadataDigest(canonical: string) {
    return createHmac('sha256', this.digestKey).update(canonical).digest()
  }
  async scoped<T>(
    identity: CloudIdentity,
    workspace: string | null,
    work: (c: PoolClient) => Promise<T>,
  ) {
    try {
      return await cloudTransaction(
        this.db,
        this.installation,
        identity,
        workspace,
        work,
      )
    } catch (e) {
      if (
        e instanceof AuthError ||
        (e instanceof Error && e.message === 'COMMIT_OUTCOME_UNKNOWN')
      )
        throw e
      if (e instanceof Error && e.message === 'CLOUD_QUOTA_EXCEEDED')
        throw new AuthError(409, e.message)
      if (e instanceof Error && e.message === 'WORKSPACE_NOT_FOUND')
        throw new AuthError(404, 'WORKSPACE_NOT_FOUND')
      if (e instanceof Error && e.message === 'CLOUD_SCHEMA_INCOMPATIBLE')
        throw new AuthError(503, e.message)
      throw new AuthError(503, 'CLOUD_UNAVAILABLE')
    }
  }
  health(identity: CloudIdentity) {
    return this.scoped(identity, null, async (c) => {
      await c.query('SELECT id FROM bb_cloud.workspaces LIMIT 0')
    })
  }
  workspaces(identity: CloudIdentity, input: unknown) {
    const { cursor, limit = 50 } = pageQuery.parse(input)
    const page = new CloudPage(
      ['workspaces', this.installation.id, identity.userId],
      (value) => this.metadataDigest(value),
    )
    const after = page.after(cursor)
    return this.scoped(identity, null, async (c) => {
      const { rows } = await c.query<{
        id: string
        name: string
        revision: string
        updatedAt: string
      }>(
        `SELECT id,name,revision::text,${updatedTime} AS "updatedAt" FROM bb_cloud.workspaces
         WHERE ($1::timestamptz IS NULL OR (updated_at,id)<($1,$2::uuid))
         ORDER BY updated_at DESC,id DESC LIMIT $3`,
        [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
      )
      return page.result(
        rows.map((r) => ({
          ...r,
          canProvision:
            identity.role === 'owner' &&
            this.installation.moderationWorkspaceIds.includes(r.id),
        })),
        limit,
      )
    })
  }
  profile(identity: CloudIdentity, w: string) {
    return this.scoped(identity, w, async (c) => {
      const row = (
        await c.query(
          `SELECT display_name AS "displayName",locale,timezone,revision::text,updated_at AS "updatedAt",statement_timestamp() AS "serverTimestamp" FROM bb_cloud.profiles WHERE workspace_id=$1 AND local_user_id=$2`,
          [w, identity.userId],
        )
      ).rows[0]
      if (!row) throw new AuthError(404, 'PROFILE_NOT_FOUND')
      return {
        workspaceId: w,
        userId: identity.userId,
        membershipStatus: 'ACTIVE',
        ...row,
      }
    })
  }
  updateProfile(
    identity: CloudIdentity,
    w: string,
    key: string,
    input: z.infer<typeof profilePatch>,
  ) {
    const hash = createHmac('sha256', this.digestKey)
      .update(
        JSON.stringify([
          'PROFILE_UPDATE',
          this.installation.id,
          w,
          identity.userId,
          input.expectedRevision,
          input.displayName,
          input.locale,
          input.timezone,
        ]),
      )
      .digest()
    return this.scoped(identity, w, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        identity.userId,
        key,
      ])
      const old = (
        await c.query(
          'SELECT * FROM bb_cloud.operation_receipts WHERE actor_id=$1 AND idempotency_key=$2',
          [identity.userId, key],
        )
      ).rows[0]
      if (old) {
        if (old.workspace_id !== w || !timingSafeEqual(old.request_hash, hash))
          throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
        return cloudReceipt(c, old)
      }
      const profile = (
        await c.query(
          'SELECT revision FROM bb_cloud.profiles WHERE workspace_id=$1 AND local_user_id=$2 FOR UPDATE',
          [w, identity.userId],
        )
      ).rows[0]
      if (!profile) throw new AuthError(404, 'PROFILE_NOT_FOUND')
      if (String(profile.revision) !== input.expectedRevision)
        throw new CloudRevisionConflict(String(profile.revision))
      if (profile.revision === 2147483647)
        throw new AuthError(409, 'REVISION_EXHAUSTED')
      const updated = (
        await c.query(
          `UPDATE bb_cloud.profiles SET display_name=$4,locale=$5,timezone=$6,revision=revision+1,updated_at=clock_timestamp()
        WHERE workspace_id=$1 AND local_user_id=$2 AND revision=$3 RETURNING revision`,
          [
            w,
            identity.userId,
            input.expectedRevision,
            input.displayName,
            input.locale,
            input.timezone,
          ],
        )
      ).rows[0]
      if (!updated) throw new AuthError(409, 'REVISION_CONFLICT')
      const op = randomUUID(),
        values = [
          op,
          this.installation.id,
          w,
          identity.userId,
          key,
          hash,
          updated.revision,
        ]
      let record
      try {
        record = (
          await c.query(
            `INSERT INTO bb_cloud.operation_receipts(operation_id,installation_id,workspace_id,actor_id,idempotency_key,request_hash,kind,resource_id,outcome,original_http_status,result_revision)
        VALUES($1,$2,$3,$4,$5,$6,'PROFILE_UPDATE',$4,'APPLIED',200,$7) RETURNING *`,
            values,
          )
        ).rows[0]
      } catch (e) {
        if (e && typeof e === 'object' && 'code' in e && e.code === '23505')
          throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
        throw e
      }
      await c.query(
        `INSERT INTO bb_cloud.audit(id,installation_id,workspace_id,actor_id,operation,resource_id,old_revision,new_revision,summary_hash)
        VALUES($1,$2,$3,$4,'PROFILE_UPDATE',$4,$5,$6,$7)`,
        [
          randomUUID(),
          this.installation.id,
          w,
          identity.userId,
          profile.revision,
          updated.revision,
          hash,
        ],
      )
      return cloudReceipt(c, record)
    })
  }
  operation(identity: CloudIdentity, id: string) {
    return this.scoped(identity, null, async (c) => {
      const row = (
        await c.query(
          'SELECT * FROM bb_cloud.operation_receipts WHERE operation_id=$1 AND actor_id=$2',
          [id, identity.userId],
        )
      ).rows[0]
      if (!row) throw new AuthError(404, 'OPERATION_NOT_FOUND')
      // The operation route has no workspace in its URL. Resolve it only from
      // the caller's RLS-authorized receipt before enabling the same scoped
      // moderation context used by the workspace routes.
      if (
        identity.role === 'owner' &&
        this.installation.moderationWorkspaceIds.includes(row.workspace_id)
      )
        await c.query("SELECT set_config('bb.moderation_workspace',$1,true)", [
          row.workspace_id,
        ])
      return {
        workspaceId: row.workspace_id,
        ...(await cloudReceipt(c, row)),
        kind: row.kind,
        outcome: row.outcome,
      }
    })
  }
}
export class CloudRevisionConflict extends AuthError {
  constructor(readonly currentRevision: string) {
    super(409, 'REVISION_CONFLICT')
  }
}
