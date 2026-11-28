import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { inTransaction } from '@blobbus/db/transaction'
import {
  activePolicyView,
  policyHistoryPage,
} from '@blobbus/config/policy-view'
import { IntakeError, type AdmissionStore } from './admission.js'
import { storedView } from './policy-commands.js'

const querySchema = z.strictObject({
  appId: activePolicyView.shape.appId.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(500))
    .optional(),
  cursor: z.string().max(240).optional(),
})
export async function policyHistory(
  store: AdmissionStore,
  actor: string,
  secret: Buffer,
  input: unknown,
  apiKey: boolean,
) {
  const parsed = querySchema.safeParse(input)
  if (!parsed.success) throw new IntakeError(400, 'INVALID_REQUEST')
  const q = parsed.data
  if ((!q.cursor || q.appId !== undefined) && q.appId !== store.manifest.appId)
    throw new IntakeError(403, 'SCOPE_DENIED')
  const tag = (v: string) =>
    createHmac('sha256', secret)
      .update(
        JSON.stringify(['policy-history', store.contextId, actor, apiKey, v]),
      )
      .digest('base64url')
  return inTransaction(store.pool, async (c) => {
    if (q.cursor)
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await c.query("SET LOCAL statement_timeout='3000ms'")
    let snapshot,
      after = 0
    if (q.cursor) {
      const match =
        /^([0-9a-f-]{36})\.([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{43})$/.exec(
          q.cursor,
        )
      if (
        !match ||
        !z.uuid().safeParse(match[1]).success ||
        !timingSafeEqual(
          Buffer.from(match[3]!),
          Buffer.from(tag(match[1] + '.' + match[2])),
        )
      )
        throw new IntakeError(409, 'CURSOR_CONTEXT_MISMATCH')
      snapshot = (
        await c.query(
          'SELECT * FROM publisher.policy_snapshots WHERE id=$1 AND actor_id=$2 AND context_id=$3 AND expires_at>clock_timestamp()',
          [match[1], actor, store.contextId],
        )
      ).rows[0]
      if (!snapshot) throw new IntakeError(410, 'CURSOR_EXPIRED')
      if (q.limit !== undefined && q.limit !== snapshot.page_size)
        throw new IntakeError(409, 'CURSOR_CONTEXT_MISMATCH')
      after = Number(match[2])
    } else {
      await c.query(
        "SELECT pg_advisory_xact_lock(hashtext('publisher-policy-pages'),hashtext($1))",
        [actor],
      )
      await c.query(
        'DELETE FROM publisher.policy_snapshots WHERE expires_at<=clock_timestamp()',
      )
      snapshot = (
        await c.query(
          `INSERT INTO publisher.policy_snapshots(context_id,actor_id,slot,page_size)
        SELECT $1,$2,n,$3 FROM generate_series(1,4) n WHERE NOT EXISTS
        (SELECT 1 FROM publisher.policy_snapshots WHERE context_id=$1 AND actor_id=$2 AND slot=n) ORDER BY n LIMIT 1 RETURNING *`,
          [store.contextId, actor, q.limit ?? 100],
        )
      ).rows[0]
      if (!snapshot) throw new IntakeError(429, 'SNAPSHOT_LIMIT', true)
      const rows = await c.query(
        `INSERT INTO publisher.policy_snapshot_rows SELECT $1,row_number() OVER(ORDER BY version DESC),version,revision,state
        FROM (SELECT version,revision,state FROM publisher.policy_views WHERE context_id=$2 AND (NOT $3 OR state IN ('ACTIVE','RETIRED')) ORDER BY version DESC LIMIT 100001) v`,
        [snapshot.id, store.contextId, apiKey],
      )
      if ((rows.rowCount ?? 0) > 100000)
        throw new IntakeError(422, 'FILTER_TOO_BROAD')
    }
    const total = Number(
      (
        await c.query(
          'SELECT coalesce(max(ordinal),0) AS n FROM publisher.policy_snapshot_rows WHERE snapshot_id=$1',
          [snapshot.id],
        )
      ).rows[0].n,
    )
    const page = await c.query(
      `WITH page AS MATERIALIZED (SELECT * FROM publisher.policy_snapshot_rows WHERE snapshot_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3)
      SELECT p.version,p.state,p.revision,coalesce(d.base_version,v.base_version) base_version,
      coalesce(d.document,v.document) document,coalesce(d.config_digest,v.config_digest) config_digest,
      CASE WHEN v.base_version IS NOT NULL THEN v.validation_report END validation_report,
      a.activated_at,a.actor_id AS activated_by,coalesce(d.reason,a.reason) reason FROM page p
      LEFT JOIN publisher.policy_draft_revisions d ON p.state='DRAFT' AND d.context_id=$4 AND d.version=p.version AND d.revision=p.revision
      LEFT JOIN publisher.policy_versions v ON p.state<>'DRAFT' AND v.context_id=$4 AND v.version=p.version
      LEFT JOIN publisher.policy_activations a ON p.state IN ('ACTIVE','RETIRED') AND a.context_id=$4 AND a.version=p.version ORDER BY p.ordinal`,
      [snapshot.id, after, snapshot.page_size, store.contextId],
    )
    const items = page.rows.map((r) => storedView(store, r)),
      end = after + items.length
    const ref = snapshot.id + '.' + end
    return policyHistoryPage.parse({
      items,
      hasMore: end < total,
      ...(end < total ? { nextCursor: ref + '.' + tag(ref) } : {}),
      totalMatched: String(total),
      snapshot: {
        id: snapshot.id,
        createdAt: snapshot.created_at.toISOString(),
        expiresAt: snapshot.expires_at.toISOString(),
      },
    })
  })
}
