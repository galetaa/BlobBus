import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'

// The caller supplies a fixed projection of authorized metadata. The signed cursor binds the resource.
export async function ownerPage<T>(
  auth: DashboardAuth,
  sign: (value: string) => Buffer,
  resource: 'users' | 'api-keys',
  query: string,
  parse: (value: unknown) => T,
  token: string | undefined,
  input: unknown,
) {
  return auth.asOwner(token, undefined, (c, owner) =>
    metadataPage(
      c,
      owner,
      sign,
      resource,
      query,
      [
        resource === 'users'
          ? owner.appIds.map((hex) => Buffer.from(hex.slice(2), 'hex'))
          : owner.appIds,
      ],
      parse,
      input,
      '',
    ),
  )
}
export async function metadataPage<T>(
  c: PoolClient,
  owner: { userId: string; authRevision: number },
  sign: (value: string) => Buffer,
  resource: 'users' | 'api-keys' | 'benchmark-runs',
  query: string,
  params: unknown[],
  parse: (value: unknown) => T,
  input: unknown,
  context: string,
) {
  const prefix =
    resource === 'users'
      ? 'page:'
      : resource === 'api-keys'
        ? 'key-page:'
        : 'bench-page:'
  const q = z
    .strictObject({
      limit: z
        .string()
        .regex(/^[1-9][0-9]{0,2}$/)
        .transform(Number)
        .refine((n) => n <= 200)
        .optional(),
      cursor: z.string().max(160).optional(),
    })
    .parse(input)

  let id: string,
    offset = 0
  if (q.cursor) {
    const m = /^([0-9a-f-]{36})\.([0-9]{1,6})\.([A-Za-z0-9_-]{43})$/.exec(
      q.cursor,
    )
    if (
      !m ||
      !z.uuid().safeParse(m[1]).success ||
      sign(prefix + m[1] + '.' + m[2]).toString('base64url') !== m[3]
    )
      throw new AuthError(400, 'INVALID_CURSOR')
    id = m[1]!
    offset = Number(m[2])
  } else {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'control.page/' + owner.userId,
    ])
    await c.query(
      'DELETE FROM control.user_list_snapshots WHERE expires_at<=statement_timestamp()',
    )
    const count = await c.query(
      'SELECT count(*) FROM control.user_list_snapshots WHERE actor_id=$1',
      [owner.userId],
    )
    if (Number(count.rows[0].count) >= 4)
      throw new AuthError(429, 'SNAPSHOT_QUOTA_EXCEEDED')
    const snapshot = await c.query(
      'INSERT INTO control.user_list_snapshots(actor_id,auth_revision,page_size,resource,scope_context) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [owner.userId, owner.authRevision, q.limit ?? 50, resource, context],
    )
    id = snapshot.rows[0].id
    await c.query("SET LOCAL statement_timeout='3000ms'")
    const rows = await c.query(query, [id, ...params])
    if ((rows.rowCount ?? 0) > 100000)
      throw new AuthError(413, 'SNAPSHOT_TOO_LARGE')
  }
  const snap = (
    await c.query(
      'SELECT * FROM control.user_list_snapshots WHERE id=$1 AND expires_at>statement_timestamp()',
      [id],
    )
  ).rows[0]
  if (!snap) throw new AuthError(410, 'CURSOR_EXPIRED')
  if (
    snap.resource !== resource ||
    snap.scope_context !== context ||
    snap.actor_id !== owner.userId ||
    snap.auth_revision !== owner.authRevision ||
    (q.limit !== undefined && q.limit !== snap.page_size)
  )
    throw new AuthError(409, 'CURSOR_CONTEXT_MISMATCH')
  const rows = (
    await c.query(
      'SELECT metadata FROM control.user_snapshot_rows WHERE snapshot_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3',
      [id, offset, snap.page_size + 1],
    )
  ).rows
  const more = rows.length > snap.page_size
  if (more) rows.pop()
  else if (!q.cursor)
    await c.query('DELETE FROM control.user_list_snapshots WHERE id=$1', [id])
  const next = id + '.' + (offset + rows.length)
  return {
    items: rows.map((r) => parse(r.metadata)),
    snapshotAt: snap.created_at.toISOString() as string,
    hasMore: more,
    ...(more
      ? {
          nextCursor: next + '.' + sign(prefix + next).toString('base64url'),
        }
      : {}),
  }
}
