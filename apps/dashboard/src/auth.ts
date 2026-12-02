import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { inTransaction } from '@blobbus/db/transaction'
import { actorSchema } from '@blobbus/config/job-drafts'
import type { ApplicationManifest } from '@blobbus/config'
import { bootstrapProfile, validateUserGrants } from './users.js'
import {
  AuthError,
  Passwords,
  loginName,
  newPassword,
  passwordParameters,
} from './password.js'

const digest = (s: Buffer) => createHash('sha256').update(s).digest()
const opaque = /^[A-Za-z0-9_-]{43}$/
function tokenBytes(value: string | undefined) {
  if (!value || !opaque.test(value)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.toString('base64url') === value ? bytes : null
}
const sessionUser = `u.id,u.login,u.display_name,u.role,u.scopes,u.auth_revision,u.cloud_membership_epoch,u.job_grants,
 ARRAY(SELECT '0x'||encode(a,'hex') FROM unnest(u.app_ids) a) AS apps`
export class DashboardAuth {
  readonly #key: Buffer
  constructor(
    readonly pool: Pool,
    readonly passwords: Passwords,
    key: Buffer,
    readonly manifest: ApplicationManifest,
  ) {
    if (key.length !== 32) throw new Error('INVALID_SESSION_KEY')
    this.#key = Buffer.from(key)
  }
  private hmac(label: string, value: Buffer | string) {
    return createHmac('sha256', this.#key)
      .update(label)
      .update('\0')
      .update(value)
      .digest()
  }
  async hasOwner() {
    return Boolean((await this.pool.query(
      "SELECT 1 FROM control.users WHERE role='owner' LIMIT 1",
    )).rowCount)
  }
  allowSetup(peer: string) {
    // A separate, non-login namespace; persisted limits survive BFF restarts.
    return this.allowLogin(peer, '\0initial-setup')
  }
  async bootstrap(input: unknown, secret: string) {
    const f = bootstrapProfile.parse(input)
    validateUserGrants(this.manifest, f.appIds, f.jobGrants)
    const hash = await this.passwords.hash(secret)
    return inTransaction(this.pool, async (c) => {
      await c.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('control.bootstrap_owner',0))",
      )
      if (
        (
          await c.query(
            "SELECT id FROM control.users WHERE role='owner' LIMIT 1",
          )
        ).rowCount
      )
        throw new AuthError(409, 'OWNER_EXISTS')
      const r = await c.query(
        `INSERT INTO control.users(login,normalized_login,display_name,password_hash,password_parameters,role,status,app_ids,scopes,job_grants)
        VALUES($1,$1,$2,$3,$4,'owner','ACTIVE',$5,$6,$7) RETURNING id`,
        [
          f.login,
          f.displayName,
          hash,
          passwordParameters,
          f.appIds.map((a) => Buffer.from(a.slice(2), 'hex')),
          f.scopes,
          JSON.stringify(f.jobGrants),
        ],
      )
      const id: string = r.rows[0].id
      await this.audit(c, 'BOOTSTRAP_OWNER', id)
      return id
    })
  }
  private audit(c: PoolClient, action: string, id: string) {
    return c.query(
      'INSERT INTO control.auth_audit(action,actor_id) VALUES($1,$2)',
      [action, id],
    )
  }
  private async allowLogin(peer: string, name: string) {
    const allowed = await inTransaction(this.pool, async (c) => {
      await c.query(
        'DELETE FROM control.login_limits WHERE expires_at<=statement_timestamp()',
      )
      for (const [label, subject, maximum] of [
        ['peer', peer, 30],
        ['login', name, 10],
      ] as const) {
        const r = await c.query(
          `INSERT INTO control.login_limits(subject,expires_at,attempts) VALUES($1,statement_timestamp()+interval '1 minute',1)
          ON CONFLICT(subject) DO UPDATE SET attempts=least(control.login_limits.attempts+1,31) RETURNING attempts`,
          [this.hmac(label, subject)],
        )
        if (r.rows[0].attempts > maximum) return false
      }
      return true
    })
    if (!allowed) throw new AuthError(429, 'LOGIN_RATE_LIMITED')
  }
  async allowCloudWrite(userId: string, workspaceId: string) {
    const allowed = await inTransaction(this.pool, async (c) => {
      await c.query(
        'DELETE FROM control.cloud_write_limits WHERE expires_at <= statement_timestamp()',
      )
      const result = await c.query(
        `INSERT INTO control.cloud_write_limits(actor_id,workspace_id,expires_at,attempts)
         VALUES($1,$2,statement_timestamp()+interval '1 minute',1)
         ON CONFLICT(actor_id,workspace_id) DO UPDATE
           SET attempts=least(control.cloud_write_limits.attempts+1,31)
         RETURNING attempts`,
        [userId, workspaceId],
      )
      return result.rows[0].attempts <= 30
    })
    if (!allowed) throw new AuthError(429, 'CLOUD_RATE_LIMITED')
  }
  async login(
    name: string,
    secret: string,
    peer: string,
    previous: string | undefined,
  ) {
    const normalized = loginName.safeParse(name).data
    await this.allowLogin(peer, normalized ?? 'invalid')
    const r = await this.pool.query(
      'SELECT id,password_hash,auth_revision,status FROM control.users WHERE normalized_login=$1',
      [normalized ?? null],
    )
    const user = r.rows[0]
    const ok = await this.passwords.verify(secret, user?.password_hash)
    if (!user || !ok || user.status !== 'ACTIVE')
      throw new AuthError(401, 'INVALID_CREDENTIALS')
    const raw = randomBytes(32),
      csrf = this.hmac('csrf', raw)
    return inTransaction(this.pool, async (c) => {
      const live = await c.query(
        "SELECT id FROM control.users WHERE id=$1 AND auth_revision=$2 AND status='ACTIVE' FOR SHARE",
        [user.id, user.auth_revision],
      )
      if (!live.rowCount) throw new AuthError(401, 'INVALID_CREDENTIALS')
      const prior = tokenBytes(previous)
      if (prior)
        await c.query(
          'UPDATE control.sessions SET revoked_at=clock_timestamp() WHERE token_digest=$1 AND revoked_at IS NULL',
          [digest(prior)],
        )
      await c.query(
        `INSERT INTO control.sessions(token_digest,user_id,auth_revision,csrf_digest,idle_expires_at,absolute_expires_at)
        VALUES($1,$2,$3,$4,statement_timestamp()+interval '30 minutes',statement_timestamp()+interval '8 hours')`,
        [digest(raw), user.id, user.auth_revision, digest(csrf)],
      )
      const token = raw.toString('base64url')
      await this.audit(c, 'LOGIN', user.id)
      return { token, view: await this.active(c, token) }
    })
  }
  private async active(
    c: PoolClient,
    token: string | undefined,
    csrf?: string,
    refreshIdle = true,
  ) {
    const raw = tokenBytes(token)
    if (!raw) throw new AuthError(401, 'SESSION_INVALID')
    const csrfBytes = this.hmac('csrf', raw)
    const r = await c.query(
      `SELECT ${sessionUser},s.id AS session_id,s.csrf_digest,s.created_at,s.absolute_expires_at,s.idle_expires_at
      FROM control.users u JOIN control.sessions s ON s.user_id=u.id AND s.auth_revision=u.auth_revision
      WHERE s.token_digest=$1 AND u.status='ACTIVE' AND s.revoked_at IS NULL AND s.idle_expires_at>clock_timestamp()
        AND s.absolute_expires_at>clock_timestamp() FOR SHARE OF u ${refreshIdle ? 'FOR UPDATE' : 'FOR SHARE'} OF s`,
      [digest(raw)],
    )
    const row = r.rows[0]
    if (!row || !timingSafeEqual(digest(csrfBytes), row.csrf_digest))
      throw new AuthError(401, 'SESSION_INVALID')
    if (csrf !== undefined) {
      const supplied = tokenBytes(csrf)
      if (!supplied || !timingSafeEqual(supplied, csrfBytes))
        throw new AuthError(403, 'CSRF_INVALID')
    }
    const expiry = refreshIdle
      ? (
          await c.query(
            `UPDATE control.sessions SET last_seen_at=statement_timestamp(),idle_expires_at=least(absolute_expires_at,statement_timestamp()+interval '30 minutes')
      WHERE id=$1 RETURNING idle_expires_at`,
            [row.session_id],
          )
        ).rows[0].idle_expires_at
      : row.idle_expires_at
    const user = actorSchema.parse({
      id: row.id,
      authRevision: row.auth_revision,
      role: row.role,
      appIds: row.apps,
      scopes: row.scopes,
      jobGrants: row.job_grants,
    })
    return {
      userId: user.id,
      login: String(row.login),
      displayName: String(row.display_name),
      role: user.role,
      appIds: user.appIds,
      scopes: user.scopes,
      jobGrants: user.jobGrants,
      csrfToken: csrfBytes.toString('base64url'),
      issuedAt: row.created_at.toISOString() as string,
      idleExpiresAt: expiry.toISOString() as string,
      absoluteExpiresAt: row.absolute_expires_at.toISOString() as string,
      authRevision: user.authRevision,
      membershipEpoch: row.cloud_membership_epoch as number,
    }
  }
  session(token: string | undefined, csrf?: string, refreshIdle = true) {
    return inTransaction(this.pool, (c) =>
      this.active(c, token, csrf, refreshIdle),
    )
  }
  evidencePageScope(userId: string, revision: number) {
    return this.hmac(
      'reader-page-scope',
      JSON.stringify([userId, revision]),
    ).toString('base64url')
  }
  evidencePageTag(scope: string, cursor: string) {
    return this.hmac('reader-page', JSON.stringify([scope, cursor])).toString(
      'base64url',
    )
  }
  signPage(value: string) {
    return this.hmac('benchmark-page', value)
  }
  asSession<T>(
    token: string | undefined,
    work: (
      c: PoolClient,
      user: Awaited<ReturnType<DashboardAuth['session']>>,
    ) => Promise<T>,
    csrf?: string,
  ) {
    return inTransaction(this.pool, async (c) =>
      work(c, await this.active(c, token, csrf)),
    )
  }
  asOwner<T>(
    token: string | undefined,
    csrf: string | undefined,
    work: (
      c: PoolClient,
      user: Awaited<ReturnType<DashboardAuth['session']>>,
    ) => Promise<T>,
  ) {
    return inTransaction(this.pool, async (c) => {
      await c.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('control.owner_operations',0))",
      )
      const user = await this.active(c, token, csrf)
      if (user.role !== 'owner') throw new AuthError(403, 'SCOPE_DENIED')
      return work(c, user)
    })
  }
  async logout(token: string | undefined, csrf: string) {
    if (!token) return
    await inTransaction(this.pool, async (c) => {
      let user
      try {
        user = await this.active(c, token, csrf)
      } catch (error) {
        if (error instanceof AuthError && error.status === 401) return
        throw error
      }
      await c.query(
        'UPDATE control.sessions SET revoked_at=clock_timestamp() WHERE token_digest=$1',
        [digest(Buffer.from(token, 'base64url'))],
      )
      await this.audit(c, 'LOGOUT', user.userId)
    })
  }
  async changePassword(
    token: string | undefined,
    csrf: string,
    old: string,
    next: string,
  ) {
    const identity = await this.session(token, csrf)
    const row = (
      await this.pool.query(
        'SELECT password_hash FROM control.users WHERE id=$1 AND auth_revision=$2',
        [identity.userId, identity.authRevision],
      )
    ).rows[0]
    if (!(await this.passwords.verify(old, row?.password_hash)))
      throw new AuthError(401, 'INVALID_CREDENTIALS')
    if (identity.role !== 'owner') newPassword.parse(next)
    const hash = await this.passwords.hash(next)
    await inTransaction(this.pool, async (c) => {
      await c.query('SELECT id FROM control.users WHERE id=$1 FOR UPDATE', [
        identity.userId,
      ])
      await this.active(c, token, csrf)
      const updated = await c.query(
        'UPDATE control.users SET password_hash=$2,password_parameters=$3,updated_at=clock_timestamp() WHERE id=$1 AND auth_revision=$4',
        [identity.userId, hash, passwordParameters, identity.authRevision],
      )
      if (!updated.rowCount) throw new AuthError(401, 'SESSION_INVALID')
      await this.audit(c, 'PASSWORD_CHANGED', identity.userId)
    })
  }
}
