import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import type { ApplicationManifest } from '@blobbus/config'
import { actorSchema, reason, revision } from '@blobbus/config/job-drafts'
import {
  AuthError,
  loginName,
  newPassword,
  password,
  passwordParameters,
} from './password.js'
import { ownerPage } from './owner-page.js'
import { OwnerKeys } from './keys.js'
import type { DashboardAuth } from './auth.js'

const displayName = z
  .string()
  .refine(
    (s) =>
      s.length > 0 &&
      [...s].length <= 120 &&
      !s.includes('\0') &&
      Buffer.from(s).toString() === s,
  )
const apps = actorSchema.shape.appIds.max(100)
const scopes = z.array(z.string().regex(/^[a-z][a-z0-9:_-]{0,63}$/)).max(100)
const grants = actorSchema.shape.jobGrants
export const bootstrapProfile = z.strictObject({
  login: loginName,
  displayName,
  appIds: apps.min(1),
  scopes,
  jobGrants: grants.default([]),
})
const mutable = z.strictObject({
  displayName,
  appIds: apps,
  scopes,
  jobGrants: grants,
  role: actorSchema.shape.role,
})
const create = mutable.extend({
  login: loginName,
  initialPassword: password,
  reason,
  jobGrants: grants.default([]),
})
const update = mutable
  .partial()
  .extend({
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    expectedRevision: revision,
    reason,
  })
  .refine((x) =>
    Object.keys(x).some((k) => k !== 'reason' && k !== 'expectedRevision'),
  )
const reset = z.strictObject({
  expectedRevision: revision,
  newPassword: password,
  reason,
})
const columns = `u.id,u.login,u.display_name AS "displayName",u.role,u.status,
 ARRAY(SELECT '0x'||encode(a,'hex') FROM unnest(u.app_ids) a) AS "appIds",u.scopes,u.job_grants AS "jobGrants",
 u.revision::text AS revision,u.created_at AS "createdAt",u.updated_at AS "updatedAt"`
const userView = mutable.extend({
  id: z.uuid(),
  login: z.string(),
  status: z.enum(['ACTIVE', 'DISABLED']),
  revision,
  createdAt: z.coerce.date().transform((v) => v.toISOString()),
  updatedAt: z.coerce.date().transform((v) => v.toISOString()),
})
const bytes = (hex: string) => Buffer.from(hex.slice(2), 'hex')
export function validateUserGrants(
  manifest: ApplicationManifest,
  appIds: readonly string[],
  jobGrants: z.infer<typeof grants>,
) {
  if (appIds.some((a) => a !== manifest.appId))
    throw new AuthError(403, 'APP_SCOPE_DENIED')
  for (const g of jobGrants) {
    if (
      !appIds.includes(g.appId) ||
      !g.streamIds.every((s) =>
        g.serviceClasses.every((k) =>
          manifest.authorizesLane(g.producer, g.producerEpoch, s, k),
        ),
      )
    )
      throw new AuthError(422, 'MANIFEST_LANE_NOT_ALLOWED')
  }
}
type Action = 'CREATE' | 'UPDATE' | 'RESET_PASSWORD'
export class OwnerUsers {
  readonly keys: OwnerKeys
  readonly #digestKey: Buffer
  constructor(
    readonly auth: DashboardAuth,
    key: Buffer,
    keyProfile: 'local-demo' | 'prod-like' = 'prod-like',
  ) {
    if (key.length !== 32) throw new Error('INVALID_CONTROL_DIGEST_KEY')
    this.#digestKey = Buffer.from(key)
    this.keys = new OwnerKeys(auth, (v) => this.sign(v), keyProfile)
  }
  private sign(value: string) {
    return createHmac('sha256', this.#digestKey).update(value).digest()
  }
  private async target(
    c: PoolClient,
    id: string,
    allowed: string[],
    lock = false,
  ) {
    const r = await c.query(
      'SELECT ' +
        columns +
        ' FROM control.users u WHERE u.id=$1 AND u.app_ids<@$2::control.bb_bytes32[]' +
        (lock ? ' FOR UPDATE OF u' : ''),
      [id, allowed.map(bytes)],
    )
    if (!r.rowCount) throw new AuthError(404, 'USER_NOT_FOUND')
    return userView.parse(r.rows[0])
  }
  async mutate(
    token: string | undefined,
    csrf: string,
    action: Action,
    targetId: string | null,
    key: string,
    input: unknown,
  ) {
    z.uuid().parse(key)
    const f =
      action === 'CREATE'
        ? create.parse(input)
        : action === 'UPDATE'
          ? update.parse(input)
          : reset.parse(input)
    const pre = await this.auth.session(token, csrf)
    if (pre.role !== 'owner') throw new AuthError(403, 'SCOPE_DENIED')
    if ('initialPassword' in f && f.role !== 'owner')
      z.object({initialPassword: newPassword}).parse(f)
    const digest = this.sign(JSON.stringify([action, targetId, f]))
    // Compute Argon2 outside the control transaction; re-read all authority before the write.
    const secret =
      'initialPassword' in f
        ? f.initialPassword
        : 'newPassword' in f
          ? f.newPassword
          : null
    const hash = secret === null ? null : await this.auth.passwords.hash(secret)
    return this.auth.asOwner(token, csrf, async (c, owner) => {
      if (
        (
          await c.query(
            'SELECT 1 FROM control.key_operations WHERE actor_id=$1 AND idempotency_key=$2',
            [owner.userId, key],
          )
        ).rowCount
      )
        throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
      const previous = (
        await c.query(
          'SELECT * FROM control.user_operations WHERE actor_id=$1 AND idempotency_key=$2',
          [owner.userId, key],
        )
      ).rows[0]
      if (previous) {
        const user = await this.target(c, previous.target_id, owner.appIds)
        if (!timingSafeEqual(digest, previous.request_digest))
          throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
        return {
          operationId: String(previous.id),
          revision: String(previous.result_revision),
          replayed: true,
          user,
        }
      }
      const before = targetId
        ? await this.target(c, targetId, owner.appIds, true)
        : null
      if (
        before &&
        before.scopes.some((scope) => !owner.scopes.includes(scope))
      )
        throw new AuthError(403, 'SCOPE_DENIED')
      if (
        before &&
        'expectedRevision' in f &&
        f.expectedRevision !== before.revision
      )
        throw new AuthError(409, 'REVISION_CONFLICT')
      let id: string
      if ('initialPassword' in f) {
        this.validate(f, owner)
        const r = await c.query(
          `INSERT INTO control.users(login,normalized_login,display_name,role,status,app_ids,scopes,job_grants,password_hash,password_parameters)
         VALUES($1,$1,$2,$3,'ACTIVE',$4,$5,$6,$7,$8) ON CONFLICT(normalized_login) DO NOTHING RETURNING id`,
          [
            f.login,
            f.displayName,
            f.role,
            f.appIds.map(bytes),
            f.scopes,
            JSON.stringify(f.jobGrants),
            hash,
            passwordParameters,
          ],
        )
        if (!r.rowCount) throw new AuthError(409, 'LOGIN_EXISTS')
        id = r.rows[0].id
      } else {
        if (!before) throw new AuthError(404, 'USER_NOT_FOUND')
        id = before.id
        if ('newPassword' in f) {
          if (before.role !== 'owner') z.object({newPassword}).parse(f)
          await c.query(
            'UPDATE control.users SET password_hash=$2,password_parameters=$3 WHERE id=$1',
            [id, hash, passwordParameters],
          )
        } else {
          const next = userView.strip().parse({ ...before, ...f })
          this.validate(next, owner)
          if (
            before.role === 'owner' &&
            before.status === 'ACTIVE' &&
            (next.role !== 'owner' || next.status !== 'ACTIVE')
          ) {
            if (
              !(
                await c.query(
                  "SELECT 1 FROM control.users WHERE role='owner' AND status='ACTIVE' AND id<>$1 LIMIT 1",
                  [id],
                )
              ).rowCount
            )
              throw new AuthError(409, 'LAST_OWNER_REQUIRED')
          }
          await c.query(
            'UPDATE control.users SET display_name=$2,role=$3,status=$4,app_ids=$5,scopes=$6,job_grants=$7 WHERE id=$1',
            [
              id,
              next.displayName,
              next.role,
              next.status,
              next.appIds.map(bytes),
              next.scopes,
              JSON.stringify(next.jobGrants),
            ],
          )
        }
      }
      const user = await this.target(c, id, owner.appIds)
      const op = await c.query(
        'INSERT INTO control.user_operations(actor_id,target_id,action,idempotency_key,request_digest,reason,result_revision) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [owner.userId, id, action, key, digest, f.reason, user.revision],
      )
      return {
        user,
        operationId: String(op.rows[0].id),
        revision: user.revision,
      }
    })
  }
  private validate(
    f: z.infer<typeof mutable>,
    owner: { appIds: string[]; scopes: string[] },
  ) {
    if (
      f.appIds.some((id) => !owner.appIds.includes(id)) ||
      f.scopes.some((scope) => !owner.scopes.includes(scope))
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    validateUserGrants(this.auth.manifest, f.appIds, f.jobGrants)
  }
  list(token: string | undefined, input: unknown) {
    return ownerPage(
      this.auth,
      (v) => this.sign(v),
      'users',
      `INSERT INTO control.user_snapshot_rows SELECT $1,row_number() OVER(ORDER BY v.login,v.id),to_jsonb(v)
         FROM (SELECT ${columns} FROM control.users u WHERE u.app_ids<@$2::control.bb_bytes32[] ORDER BY u.login,u.id LIMIT 100001) v`,
      (row) => userView.parse(row),
      token,
      input,
    )
  }
}
