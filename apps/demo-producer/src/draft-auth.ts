import { createHash, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import { inTransaction } from '@blobbus/db/transaction'
import { actorSchema, DraftError, type JobActor } from './draft-types.js'

// The server takes identity exclusively from an active local-control session. The service credential
// places an additional ceiling on what the BFF can request. Both are rechecked for every operation.
export class JobServiceAuth {
  readonly #verifier: Buffer
  constructor(
    readonly control: Pool,
    token: string,
    readonly appId: string,
    readonly serviceScopes: readonly string[],
  ) {
    if (!/^[0-9a-f]{64}$/.test(token))
      throw new Error('INVALID_SERVICE_CREDENTIAL')
    this.#verifier = createHash('sha256').update(token, 'ascii').digest()
  }
  acceptsBearer(bearer: unknown) {
    const match =
      typeof bearer === 'string' ? /^Bearer ([0-9a-f]{64})$/.exec(bearer) : null
    return Boolean(
      match &&
        timingSafeEqual(
          createHash('sha256').update(match[1]!, 'ascii').digest(),
          this.#verifier,
        ),
    )
  }
  async withActor<T>(
    bearer: unknown,
    session: unknown,
    work: (actor: JobActor) => T,
  ) {
    if (!this.acceptsBearer(bearer))
      throw new DraftError(401, 'INVALID_SERVICE_CREDENTIAL')
    if (
      typeof session !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(session) ||
      Buffer.from(session, 'base64url').toString('base64url') !== session
    )
      throw new DraftError(401, 'SESSION_INVALID')
    return inTransaction(this.control, async (c) => {
      const result = await c.query('SELECT * FROM control.lock_job_actor($1)', [
        createHash('sha256').update(Buffer.from(session, 'base64url')).digest(),
      ])
      const user = result.rows[0]
      if (!user) throw new DraftError(401, 'SESSION_INVALID')
      const current = actorSchema.parse({
        id: user.id,
        authRevision: user.auth_revision,
        role: user.role,
        appIds: user.app_ids,
        scopes: user.scopes,
        jobGrants: user.job_grants,
      })
      return work({
        ...current,
        appIds: current.appIds.filter((id) => id === this.appId),
        scopes: current.scopes.filter((scope) =>
          this.serviceScopes.includes(scope),
        ),
      })
    })
  }
}
