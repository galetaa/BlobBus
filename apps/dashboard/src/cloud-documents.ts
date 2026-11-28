import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { CloudIdentity } from '@blobbus/db/cloud'
import type { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { AuthError } from './password.js'
import { WorkspaceCloud, CloudRevisionConflict, revision } from './cloud.js'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/),
  addr = z.string().regex(/^0x[0-9a-f]{40}$/)
const decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .refine((v) => BigInt(v) < 2n ** 64n)
const chain = z
  .string()
  .regex(/^[1-9][0-9]{0,77}$/)
  .refine((v) => BigInt(v) < 2n ** 256n)
const text = (max: number) =>
  z
    .string()
    .refine(
      (s) => s.trim().length > 0 && [...s].length <= max && !s.includes('\0'),
    )
const reason = text(500),
  noteBody = text(2000).refine(
    (s) => Buffer.byteLength(s) <= 8000 && !/<\/?[a-z][^>]*>/i.test(s),
  )
const context = z.strictObject({ chainId: chain, registry: addr, appId: hash })
const filterBase = z.strictObject({ schemaVersion: z.literal(1), appId: hash })
const eventFilters = filterBase
  .extend({
    producer: addr.optional(),
    producerEpoch: decimal.optional(),
    streamId: hash.optional(),
    laneId: hash.optional(),
    eventId: hash.optional(),
    sequenceFrom: decimal.optional(),
    sequenceTo: decimal.optional(),
    serviceClass: z.number().int().min(1).max(3).optional(),
    schemaId: hash.optional(),
    verification: z
      .enum(['UNVERIFIED', 'VALID', 'INVALID', 'CONFLICT'])
      .optional(),
    transport: z.enum(['BLOB', 'CALLDATA']).optional(),
    blockFrom: decimal.optional(),
    blockTo: decimal.optional(),
    chainState: z.enum(['INCLUDED', 'FINALIZED', 'ORPHANED']).optional(),
    availability: z
      .enum(['UNKNOWN', 'AVAILABLE', 'UNAVAILABLE', 'CORRUPT'])
      .optional(),
  })
  .refine(
    (f) =>
      (!f.sequenceFrom ||
        !f.sequenceTo ||
        BigInt(f.sequenceFrom) <= BigInt(f.sequenceTo)) &&
      (!f.blockFrom || !f.blockTo || BigInt(f.blockFrom) <= BigInt(f.blockTo)),
  )
const viewKind = z.enum(['EVENTS', 'BENCHMARKS']),
  visibility = z.enum(['PRIVATE', 'WORKSPACE'])
const view = context.extend({
  name: text(120),
  viewKind,
  visibility,
  filters: z.record(z.string(), z.unknown()),
})
const note = context.extend({ eventId: hash, body: noteBody })
const noteEdit = z.strictObject({
  expectedRevision: revision,
  body: noteBody,
  reason: reason.optional(),
})
const viewEdit = z
  .strictObject({
    expectedRevision: revision,
    name: text(120).optional(),
    filters: z.record(z.string(), z.unknown()).optional(),
    visibility: visibility.optional(),
    reason: reason.optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.filters !== undefined ||
      v.visibility !== undefined,
  )
const remove = z.strictObject({ expectedRevision: revision, reason })
const query = z.strictObject({
  appId: hash.optional(),
  chainId: chain.optional(),
  registry: addr.optional(),
  eventId: hash.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .refine((n) => n <= 200)
    .optional(),
  cursor: z.string().max(1400).optional(),
})
const bytes = (s: string) => Buffer.from(s.slice(2), 'hex')
type Kind = 'views' | 'notes'
type Actor = CloudIdentity & { scopes: readonly string[] }
const tables = {
  views: 'bb_cloud.saved_views',
  notes: 'bb_cloud.event_notes',
} as const
const ownership = { views: 'owner_user_id', notes: 'author_user_id' } as const
function publicFields(kind: Kind) {
  const content =
    kind === 'views'
      ? `name,view_kind AS "viewKind",filters,visibility,owner_user_id AS "ownerUserId"`
      : `body,'0x'||encode(event_id,'hex') AS "eventId",author_user_id AS "authorUserId"`
  return `id,workspace_id AS "workspaceId",chain_id::text AS "chainId",'0x'||encode(registry,'hex') AS registry,'0x'||encode(app_id,'hex') AS "appId",revision::text AS revision,
  to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt",created_at AS "createdAt",${content}`
}
function checkedFilters(
  filters: Record<string, unknown>,
  kind: 'EVENTS' | 'BENCHMARKS',
  appId: string,
) {
  const durable = { ...filters }
  for (const field of [
    'cursor',
    'snapshot',
    'session',
    'queryToken',
    'snapshotId',
  ])
    delete durable[field]
  const result = (kind === 'EVENTS' ? eventFilters : filterBase).safeParse(
    durable,
  )
  if (
    !result.success ||
    result.data.appId !== appId ||
    Buffer.byteLength(JSON.stringify(result.data)) > 8192
  )
    throw new AuthError(400, 'INVALID_SAVED_FILTER')
  return result.data
}
function stable(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(stable)
  if (input && typeof input === 'object')
    return Object.fromEntries(
      Object.entries(input)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    )
  return input
}
export class CloudDocuments {
  constructor(
    readonly cloud: WorkspaceCloud,
    private readonly reader?: ReaderEventClient,
  ) {}
  private mac(value: unknown) {
    return this.cloud.metadataDigest(JSON.stringify(stable(value)))
  }
  private context(actor: Actor, c: z.infer<typeof context>) {
    const m = this.cloud.installation
    if (
      c.chainId !== m.chainId ||
      c.registry !== m.registry ||
      !m.appIds.includes(c.appId) ||
      !actor.appIds.includes(c.appId)
    )
      throw new AuthError(403, 'APP_SCOPE_DENIED')
  }
  private readPermission(actor: Actor, kind: Kind) {
    if (kind === 'notes' && !actor.scopes.includes('events:read'))
      throw new AuthError(403, 'SCOPE_DENIED')
  }
  async list(actor: Actor, w: string, kind: Kind, input: unknown) {
    this.readPermission(actor, kind)
    const { cursor, limit = 50, ...f } = query.parse(input)
    if (kind === 'views' && f.eventId)
      throw new AuthError(400, 'UNSUPPORTED_FILTER')
    if (f.appId && !actor.appIds.includes(f.appId))
      throw new AuthError(403, 'APP_SCOPE_DENIED')
    const scope = [
        'list',
        this.cloud.installation.id,
        w,
        actor.userId,
        kind,
        f,
      ],
      claims = z.tuple([
        z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
        z.uuid(),
      ])
    let after: [string, string] | undefined
    if (cursor) {
      try {
        const [raw, mac, ...extra] = cursor.split('.')
        if (
          !raw ||
          !mac ||
          extra.length ||
          !timingSafeEqual(
            this.mac([...scope, raw]),
            Buffer.from(mac, 'base64url'),
          )
        )
          throw Error()
        after = claims.parse(
          JSON.parse(Buffer.from(raw, 'base64url').toString()),
        )
      } catch {
        throw new AuthError(400, 'INVALID_CURSOR')
      }
    }
    return this.cloud.scoped(actor, w, async (c) => {
      const rows = (
        await c.query(
          `SELECT ${publicFields(kind)} FROM ${tables[kind]}
        WHERE workspace_id=$1 AND ($2::bytea IS NULL OR app_id=$2) AND ($3::numeric IS NULL OR chain_id=$3) AND ($4::bytea IS NULL OR registry=$4)
        AND ($5::timestamptz IS NULL OR (updated_at,id)<($5,$6::uuid)) ${kind === 'notes' ? 'AND ($8::bytea IS NULL OR event_id=$8)' : ''} ORDER BY updated_at DESC,id DESC LIMIT $7`,
          [
            w,
            f.appId ? bytes(f.appId) : null,
            f.chainId ?? null,
            f.registry ? bytes(f.registry) : null,
            after?.[0] ?? null,
            after?.[1] ?? null,
            limit + 1,
            ...(kind === 'notes' ? [f.eventId ? bytes(f.eventId) : null] : []),
          ],
        )
      ).rows
      const items = rows.slice(0, limit)
      const last = rows[limit - 1]
      if (rows.length <= limit)
        return { items, consistency: 'LIVE', hasMore: false }
      const raw = Buffer.from(
        JSON.stringify([last.updatedAt, last.id]),
      ).toString('base64url')
      return {
        items,
        consistency: 'LIVE',
        hasMore: true,
        nextCursor: raw + '.' + this.mac([...scope, raw]).toString('base64url'),
      }
    })
  }
  get(actor: Actor, w: string, kind: Kind, id: string) {
    this.readPermission(actor, kind)
    return this.cloud.scoped(actor, w, async (c) => {
      const row = (
        await c.query(
          `SELECT ${publicFields(kind)} FROM ${tables[kind]} WHERE workspace_id=$1 AND id=$2`,
          [w, id],
        )
      ).rows[0]
      if (!row) throw new AuthError(404, 'RESOURCE_NOT_FOUND')
      return row
    })
  }
  async mutate(
    actor: Actor,
    w: string,
    kind: Kind,
    id: string | null,
    method: 'POST' | 'PATCH' | 'DELETE',
    key: string,
    input: unknown,
  ) {
    this.readPermission(actor, kind)
    const create =
      method === 'POST'
        ? kind === 'notes'
          ? note.parse(input)
          : view.parse(input)
        : null
    const edit =
      method === 'PATCH'
        ? kind === 'notes'
          ? noteEdit.parse(input)
          : viewEdit.parse(input)
        : null
    const deleted = method === 'DELETE' ? remove.parse(input) : null
    if (create) {
      this.context(actor, create)
      if ('filters' in create)
        create.filters = checkedFilters(
          create.filters,
          create.viewKind,
          create.appId,
        )
    }
    const opKind = kind.toUpperCase() + '_' + method
    const hash = this.mac([
      'mutation',
      this.cloud.installation.id,
      w,
      actor.userId,
      opKind,
      id,
      create ?? edit ?? deleted,
    ])
    const oldReceipt = async (c: PoolClient) => {
      const old = (
        await c.query(
          'SELECT operation_id,resource_id,request_hash,result_revision,resource_deleted,workspace_id FROM bb_cloud.operation_receipts WHERE actor_id=$1 AND idempotency_key=$2',
          [actor.userId, key],
        )
      ).rows[0]
      if (!old) return null
      if (old.workspace_id !== w || !timingSafeEqual(old.request_hash, hash))
        throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
      return {
        operationId: String(old.operation_id),
        resourceId: String(old.resource_id),
        revision: String(old.result_revision),
        deleted: Boolean(old.resource_deleted),
      }
    }
    if (create && 'eventId' in create) {
      const old = await this.cloud.scoped(actor, w, async (c) => {
        if (
          !(
            await c.query(
              'SELECT 1 FROM bb_cloud.workspace_apps WHERE workspace_id=$1 AND app_id=$2',
              [w, bytes(create.appId)],
            )
          ).rowCount
        )
          throw new AuthError(403, 'APP_SCOPE_DENIED')
        return oldReceipt(c)
      })
      if (old) return old
      if (!this.reader) throw new AuthError(503, 'READER_UNAVAILABLE')
      const event = await this.reader.get(create.eventId)
      if (
        event.metadata.appId !== create.appId ||
        event.metadata.chainId !== create.chainId ||
        event.metadata.registry !== create.registry
      )
        throw new AuthError(403, 'APP_SCOPE_DENIED')
    }
    return this.cloud.scoped(actor, w, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        actor.userId,
        key,
      ])
      const old = await oldReceipt(c)
      if (old) return old
      const resourceId = id ?? randomUUID()
      let previous: number | null = null,
        revision = 1,
        appId: Buffer
      if (create) {
        appId = bytes(create.appId)
        if (
          !(
            await c.query(
              'SELECT 1 FROM bb_cloud.workspace_apps WHERE workspace_id=$1 AND app_id=$2',
              [w, appId],
            )
          ).rowCount
        )
          throw new AuthError(403, 'APP_SCOPE_DENIED')
        const values = [
          resourceId,
          w,
          actor.userId,
          create.chainId,
          bytes(create.registry),
          appId,
        ]
        if ('eventId' in create)
          await c.query(
            'INSERT INTO bb_cloud.event_notes(id,workspace_id,author_user_id,chain_id,registry,app_id,event_id,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
            [...values, bytes(create.eventId), create.body],
          )
        else
          await c.query(
            'INSERT INTO bb_cloud.saved_views(id,workspace_id,owner_user_id,chain_id,registry,app_id,name,view_kind,filters,visibility) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [
              ...values,
              create.name,
              create.viewKind,
              JSON.stringify(create.filters),
              create.visibility,
            ],
          )
      } else {
        const change = edit ?? deleted
        if (!change || !id) throw new AuthError(400, 'INVALID_REQUEST')
        const target = (
          await c.query(
            `SELECT * FROM ${tables[kind]} WHERE workspace_id=$1 AND id=$2 FOR UPDATE`,
            [w, id],
          )
        ).rows[0]
        if (!target) throw new AuthError(404, 'RESOURCE_NOT_FOUND')
        if (
          target[ownership[kind]] !== actor.userId &&
          (!change.reason ||
            actor.role !== 'owner' ||
            !this.cloud.installation.moderationWorkspaceIds.includes(w) ||
            (kind === 'views' && target.visibility !== 'WORKSPACE'))
        )
          throw new AuthError(403, 'SCOPE_DENIED')
        if (String(target.revision) !== change.expectedRevision)
          throw new CloudRevisionConflict(String(target.revision))
        if (kind === 'views' && target.filters?.schemaVersion !== 1)
          throw new AuthError(409, 'FILTER_VERSION_UNSUPPORTED')
        previous = Number(target.revision)
        if (previous >= 2147483647 && !deleted)
          throw new AuthError(409, 'REVISION_EXHAUSTED')
        appId = target.app_id
        const args = [w, id, previous]
        let row
        if (deleted)
          row = await c.query(
            `DELETE FROM ${tables[kind]} WHERE workspace_id=$1 AND id=$2 AND revision=$3`,
            args,
          )
        else if (edit && 'body' in edit)
          row = await c.query(
            'UPDATE bb_cloud.event_notes SET body=$4,revision=revision+1,updated_at=clock_timestamp() WHERE workspace_id=$1 AND id=$2 AND revision=$3',
            [...args, edit.body],
          )
        else if (edit) {
          const filters = edit.filters
            ? checkedFilters(
                edit.filters,
                target.view_kind,
                '0x' + appId.toString('hex'),
              )
            : null
          if (
            edit.visibility === 'PRIVATE' &&
            target.owner_user_id !== actor.userId
          )
            throw new AuthError(403, 'SCOPE_DENIED')
          row = await c.query(
            'UPDATE bb_cloud.saved_views SET name=coalesce($4,name),filters=coalesce($5,filters),visibility=coalesce($6,visibility),revision=revision+1,updated_at=clock_timestamp() WHERE workspace_id=$1 AND id=$2 AND revision=$3',
            [
              ...args,
              edit.name ?? null,
              filters ? JSON.stringify(filters) : null,
              edit.visibility ?? null,
            ],
          )
        }
        if (!row?.rowCount) throw new AuthError(403, 'SCOPE_DENIED')
        revision = deleted ? previous : previous + 1
      }
      const operationId = randomUUID()
      try {
        await c.query(
          `INSERT INTO bb_cloud.operation_receipts(operation_id,installation_id,workspace_id,app_id,actor_id,idempotency_key,request_hash,kind,resource_id,outcome,original_http_status,result_revision,resource_deleted)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'APPLIED',$10,$11,$12)`,
          [
            operationId,
            this.cloud.installation.id,
            w,
            appId,
            actor.userId,
            key,
            hash,
            opKind,
            resourceId,
            create ? 201 : 200,
            revision,
            Boolean(deleted),
          ],
        )
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          err.code === '23505'
        )
          throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
        throw err
      }
      await c.query(
        `INSERT INTO bb_cloud.audit(id,installation_id,workspace_id,app_id,actor_id,operation,resource_id,old_revision,new_revision,summary_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          randomUUID(),
          this.cloud.installation.id,
          w,
          appId,
          actor.userId,
          opKind,
          resourceId,
          previous,
          deleted ? null : revision,
          hash,
        ],
      )
      return {
        operationId,
        resourceId,
        revision: String(revision),
        deleted: Boolean(deleted),
      }
    })
  }
}
