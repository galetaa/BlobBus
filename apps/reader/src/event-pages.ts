import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { freezeDlqPage } from './dlq-page.js'
import { authorizeSubscription } from './subscription-access.js'
import { freezeLaneSearch } from './lane-search.js'
import { eventReadScope, freezeEventSearch } from './event-search.js'
import {
  dlqFilters,
  evidenceFilters,
  eventSearchFilters,
  laneSearchFilters,
  unsupportedReaderFilter,
} from '@blobbus/config/reader-view'
import { checkApiGrant } from '@blobbus/db/api-grant'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const base = {
  appId: hash.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(500))
    .optional(),
  cursor: z.string().min(1).max(180).optional(),
  sort: z.string().min(1).max(64).optional(),
}
const signatureQuery = evidenceFilters.signatures.extend(base)
const occurrenceQuery = evidenceFilters.occurrences.extend(base)
const eventQuery = eventSearchFilters.extend(base)
const queries = {
  events: eventQuery,
  dlq: dlqFilters.extend(base),
  lanes: laneSearchFilters.extend(base),
  signatures: signatureQuery,
  occurrences: occurrenceQuery,
}
type Resource = keyof typeof queries
const order = {
  events: 'firstSeenAt,ingestId',
  dlq: 'deliveryId',
  lanes: 'laneId',
  signatures: 'checkedAt,id',
  occurrences: 'blockNumber,logIndex,recordIndex,publicationId',
}
// Only immutable identities are hydrated after selecting at most one page of snapshot rows.
const catalogueIdentity = {
  events: {
    table: 'event_identity_metadata',
    column: 'event_id',
    key: 'eventId',
  },
  lanes: { table: 'lane_identity_metadata', column: 'lane_id', key: 'laneId' },
} as const
const cursorPattern =
  /^([0-9a-f-]{36})\.([1-9][0-9]{0,4})\.([0-9]{13})\.([A-Za-z0-9_-]{43})$/
function mac(key: Buffer, value: string) {
  return createHmac('sha256', key)
    .update('reader/evidence/v1\0')
    .update(value)
    .digest('base64url')
}

async function freezeRows(
  c: PoolClient,
  resource: Resource,
  id: string,
  ctx: string,
  eventId: Buffer,
  f: Record<string, string | undefined>,
) {
  const signatures = resource === 'signatures'
  const source = signatures
    ? `SELECT checked_at,id,jsonb_build_object('signatureHash','0x'||encode(signature_hash,'hex'),
         'cryptoResult',crypto_result) metadata FROM reader.event_signatures
       WHERE context_id=$2 AND event_id=$3
         AND ($4::bytea IS NULL OR signature_hash=$4) AND ($5::text IS NULL OR crypto_result=$5)
       ORDER BY checked_at,id LIMIT 100001`
    : `SELECT number,log_index,record_index,id,metadata FROM reader.occurrence_metadata
       WHERE context_id=$2 AND event_id=$3
         AND ($4::text IS NULL OR metadata->>'transactionHash'=$4)
         AND ($5::text IS NULL OR metadata->>'transport'=$5)
         AND ($6::numeric IS NULL OR number>=$6) AND ($7::numeric IS NULL OR number<=$7)
         AND ($8::text IS NULL OR metadata->>'chainState'=$8)
         AND ($9::text IS NULL OR metadata->>'availability'=$9)
       ORDER BY number,log_index,record_index,id LIMIT 100001`
  const sorts = signatures
    ? 'checked_at,id'
    : 'number,log_index,record_index,id'
  const values = signatures
    ? [f.signatureHash ? dbBytes(f.signatureHash) : null, f.cryptoResult]
    : [
        f.txHash,
        f.transport,
        f.blockFrom,
        f.blockTo,
        f.chainState,
        f.availability,
      ]
  const result = await c.query(
    `WITH frozen AS MATERIALIZED (${source}),
       size AS (SELECT count(*) AS n FROM frozen),
       stored AS (INSERT INTO reader.api_snapshot_rows(snapshot_id,ordinal,metadata)
         SELECT $1,row_number() OVER(ORDER BY ${sorts}),metadata FROM frozen WHERE (SELECT n FROM size)<=100000)
     SELECT n FROM size`,
    [id, ctx, eventId, ...values],
  )
  if (Number(result.rows[0].n) > 100000) throw new Error('FILTER_TOO_BROAD')
}

type Snapshot = {
  id: string
  context_id: string
  principal_id: string
  event_id: Buffer | null
  scope_digest: Buffer | null
  resource: Resource
  filters: Record<string, string>
  page_size: number
  created_at: Date
  expires_at: Date
}
type Selection = {
  principal: string
  ctx: string
  event: Buffer | null
  scope: Awaited<ReturnType<typeof eventReadScope>> | null
  resource: Resource
  limit: number | undefined
  requested: Record<string, string | undefined>
}
async function resumeSnapshot(
  c: PoolClient,
  key: Buffer,
  cursor: string,
  { principal, ctx, event, resource, limit, requested, scope }: Selection,
) {
  const match = cursorPattern.exec(cursor)
  if (!match || !z.uuid().safeParse(match[1]).success)
    throw new Error('INVALID_CURSOR')
  const [, snapshotId, position, expiry, tag] = match
  const expected = mac(key, [snapshotId, position, expiry].join('.'))
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(tag!)))
    throw new Error('INVALID_CURSOR')
  const info = (
    await c.query<Snapshot & { expired: boolean }>(
      `SELECT s.*,(statement_timestamp()>=to_timestamp($2::bigint/1000.0) OR s.expires_at<=statement_timestamp()) expired
                 FROM (SELECT 1) probe LEFT JOIN reader.api_snapshots s ON s.id=$1`,
      [snapshotId, expiry],
    )
  ).rows[0]
  if (info?.expired) throw new Error('CURSOR_EXPIRED')
  if (!info?.id) throw new Error('INVALID_CURSOR')
  if (
    info.principal_id !== principal ||
    info.context_id !== ctx ||
    (event
      ? !info.event_id || !event.equals(info.event_id)
      : info.event_id !== null) ||
    (scope &&
      (!info.scope_digest || !scope.digest.equals(info.scope_digest))) ||
    info.resource !== resource ||
    (limit !== undefined && info.page_size !== limit) ||
    Object.entries(requested).some(([k, v]) => info.filters[k] !== v)
  )
    throw new Error('CURSOR_CONTEXT_MISMATCH')
  return { snap: info, after: Number(position) }
}
async function createSnapshot(
  c: PoolClient,
  appId: string,
  deadline: number,
  { principal, ctx, event, resource, limit, requested, scope }: Selection,
) {
  if (!requested.appId) throw new Error('INVALID_REQUEST')
  if (requested.appId !== appId) throw new Error('NOT_FOUND')
  if (requested.sort && requested.sort !== order[resource])
    throw new Error('UNSUPPORTED_FILTER')
  const filters: Record<string, string | undefined> = {
    ...requested,
    sort: order[resource],
  }
  if (
    filters.blockFrom &&
    filters.blockTo &&
    BigInt(filters.blockFrom) > BigInt(filters.blockTo)
  )
    throw new Error('INVALID_REQUEST')
  if (
    filters.sequenceFrom &&
    filters.sequenceTo &&
    BigInt(filters.sequenceFrom) > BigInt(filters.sequenceTo)
  )
    throw new Error('INVALID_REQUEST')
  if (
    filters.timeFrom &&
    filters.timeTo &&
    (
      await c.query('SELECT $1::timestamptz > $2::timestamptz AS reversed', [
        filters.timeFrom,
        filters.timeTo,
      ])
    ).rows[0].reversed
  )
    throw new Error('INVALID_REQUEST')
  await c.query(
    'DELETE FROM reader.api_snapshots WHERE expires_at<=transaction_timestamp()',
  )
  const snap = (
    await c.query<Snapshot>(
      `INSERT INTO reader.api_snapshots(principal_id,slot,context_id,event_id,resource,filters,page_size,scope_digest)
                 SELECT $1,n,$2,$3,$4,$5,$6,$7 FROM generate_series(1,4) AS n
                 WHERE NOT EXISTS(SELECT 1 FROM reader.api_snapshots WHERE principal_id=$1 AND slot=n)
                 ORDER BY n LIMIT 1 ON CONFLICT(principal_id,slot) DO NOTHING RETURNING *`,
      [principal, ctx, event, resource, filters, limit ?? 100, scope?.digest],
    )
  ).rows[0]
  if (!snap) throw new Error('SNAPSHOT_LIMIT')
  const remaining = Math.floor(deadline - performance.now())
  if (remaining < 1) throw new Error('SNAPSHOT_BUILD_BUSY')
  await c.query("SELECT set_config('statement_timeout',$1,true)", [
    String(remaining),
  ])
  if (resource === 'events' && scope)
    await freezeEventSearch(c, snap.id, ctx, scope.grants, filters)
  else if (resource === 'lanes' && scope)
    await freezeLaneSearch(c, snap.id, ctx, scope.grants, filters)
  else if (resource === 'dlq' && filters.subscriptionId)
    await freezeDlqPage(c, snap.id, ctx, filters.subscriptionId, filters)
  else if (event) await freezeRows(c, resource, snap.id, ctx, event, filters)
  else throw new Error('INVALID_REQUEST')
  if (performance.now() >= deadline) throw new Error('SNAPSHOT_BUILD_BUSY')
  return { snap, after: 0 }
}

export function eventPageRoutes(
  api: FastifyInstance,
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
) {
  for (const resource of [
    'events',
    'lanes',
    'signatures',
    'occurrences',
  ] as const) {
    const catalogue = resource === 'events' || resource === 'lanes'
    api.get(
      catalogue ? '/v1/' + resource : '/v1/events/:id/' + resource,
      async (r) => {
        const event = catalogue
          ? null
          : dbBytes(z.strictObject({ id: hash }).parse(r.params).id)
        const parsed = queries[resource].safeParse(r.query)
        if (!parsed.success) {
          if (unsupportedReaderFilter(parsed.error))
            throw new Error('UNSUPPORTED_FILTER')
          throw parsed.error
        }
        const { cursor, limit, ...requested } = parsed.data
        const coarse = await checkApiGrant(
          auth,
          r.headers.authorization,
          appId,
          undefined,
          'events:read',
        )
        if (coarse.error) throw new Error(coarse.error)
        const scope = event
          ? null
          : await eventReadScope(auth, coarse.id, appId)
        if (event) {
          const row = (
            await db.query(
              `SELECT l.producer,l.producer_epoch,e.service_class FROM reader.event_contents e
         JOIN reader.lanes l ON l.id=e.lane_pk WHERE e.context_id=$1 AND e.event_id=$2`,
              [ctx, event],
            )
          ).rows[0]
          if (!row) throw new Error('NOT_FOUND')
          const grant = await checkApiGrant(
            auth,
            r.headers.authorization,
            appId,
            {
              producer: dbHex(row.producer),
              producerEpoch: String(row.producer_epoch),
              serviceClass: row.service_class,
            },
            'events:read',
          )
          if (grant.error)
            throw new Error(
              grant.error === 'SCOPE_DENIED' ? 'NOT_FOUND' : grant.error,
            )
        }
        return snapshotPage(db, appId, cursor, r.id, {
          principal: coarse.id,
          scope,
          ctx,
          event,
          resource,
          limit,
          requested,
        })
      },
    )
  }
  api.get('/v1/subscriptions/:id/dlq', async (r) => {
    const subscriptionId = z
      .strictObject({ id: z.uuid() })
      .parse(r.params)
      .id.toLowerCase()
    const parsed = queries.dlq.safeParse(r.query)
    if (!parsed.success) {
      if (unsupportedReaderFilter(parsed.error))
        throw new Error('UNSUPPORTED_FILTER')
      throw parsed.error
    }
    const principal = await authorizeSubscription(
      auth,
      r.headers.authorization,
      appId,
      subscriptionId,
      'read',
    )
    const { limit, cursor, ...filters } = parsed.data
    return snapshotPage(db, appId, cursor, r.id, {
      principal,
      scope: null,
      ctx,
      event: null,
      resource: 'dlq',
      limit,
      requested: { ...filters, subscriptionId },
    })
  })
}

async function snapshotPage(
  db: Pool,
  appId: string,
  cursor: string | undefined,
  requestId: string,
  selection: Selection,
) {
  const { resource, ctx } = selection
  const catalogue = resource === 'events' || resource === 'lanes'
  const identity = catalogue ? catalogueIdentity[resource] : null
  const deadline = performance.now() + 3000
  for (let attempt = 0; ; attempt++) {
    try {
      return await inTransaction(db, async (c) => {
        await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        await c.query("SET LOCAL statement_timeout='3000ms'")
        const key: Buffer = (
          await c.query('SELECT key_bytes FROM reader.api_cursor_key')
        ).rows[0].key_bytes
        const { snap, after } = cursor
          ? await resumeSnapshot(c, key, cursor, selection)
          : await createSnapshot(c, appId, deadline, selection)
        const total =
          (
            await c.query(
              'SELECT max(ordinal) AS last FROM reader.api_snapshot_rows WHERE snapshot_id=$1',
              [snap.id],
            )
          ).rows[0].last ?? 0
        const page = (
          await c.query(
            identity
              ? `WITH page AS MATERIALIZED (SELECT metadata,ordinal FROM reader.api_snapshot_rows
                         WHERE snapshot_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3)
                       SELECT i.metadata||p.metadata AS metadata,p.ordinal FROM page p JOIN reader.${identity.table} i
                         ON i.context_id=$4 AND i.${identity.column}=decode(substr(p.metadata->>'${identity.key}',3),'hex')
                       ORDER BY p.ordinal`
              : 'SELECT metadata,ordinal FROM reader.api_snapshot_rows WHERE snapshot_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3',
            catalogue
              ? [snap.id, after, snap.page_size, ctx]
              : [snap.id, after, snap.page_size],
          )
        ).rows
        const last = page.at(-1)?.ordinal ?? 0
        const hasMore = last < total
        const token = [snap.id, last, snap.expires_at.getTime()].join('.')
        if (!cursor && !hasMore)
          await c.query('DELETE FROM reader.api_snapshots WHERE id=$1', [
            snap.id,
          ])
        return {
          snapshot: {
            id: snap.id,
            createdAt: snap.created_at.toISOString(),
            expiresAt: snap.expires_at.toISOString(),
          },
          items: page.map((item) => item.metadata),
          totalMatched: String(total),
          hasMore,
          ...(hasMore ? { nextCursor: token + '.' + mac(key, token) } : {}),
          requestId,
        }
      })
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === '40001' || code === '40P01') {
        if (attempt < 4) continue
        throw new Error('SNAPSHOT_BUILD_BUSY')
      }
      if (code === '57014') throw new Error('SNAPSHOT_BUILD_BUSY')
      throw error
    }
  }
}
