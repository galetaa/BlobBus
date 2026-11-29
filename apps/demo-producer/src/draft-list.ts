import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  binary,
  requireScope,
  DraftError,
  draftColumns,
  draftView,
  type JobActor,
} from './draft-types.js'
import { transaction } from './database.js'

const query = z.strictObject({
  appId: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/)
    .optional(),
  state: z.enum(['DRAFT', 'PUBLISHED']).optional(),
  mine: z.literal('1').optional(),
  search: z.string().max(480).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .refine((n) => n <= 200)
    .optional(),
  cursor: z.string().min(1).max(1024).optional(),
})
const continuation = z.strictObject({
  id: z.uuid(),
  offset: z.number().int().positive().max(10000),
})
export class DraftPages {
  constructor(
    readonly db: DatabaseSync,
    private readonly secret: Buffer,
  ) {
    if (secret.length < 32) throw new Error('INVALID_CURSOR_KEY')
  }
  private seal(id: string, offset: number) {
    const raw = Buffer.from(JSON.stringify({ id, offset })).toString(
      'base64url',
    )
    return (
      raw +
      '.' +
      createHmac('sha256', this.secret).update(raw).digest('base64url')
    )
  }
  private unseal(value: string) {
    const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value)
    if (!m) throw new DraftError(400, 'INVALID_CURSOR')
    const mac = createHmac('sha256', this.secret)
      .update(m[1]!)
      .digest('base64url')
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(m[2]!)))
      throw new DraftError(400, 'INVALID_CURSOR')
    try {
      return continuation.parse(
        JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')),
      )
    } catch {
      throw new DraftError(400, 'INVALID_CURSOR')
    }
  }
  page(actor: JobActor, input: unknown) {
    const validated = query.safeParse(input)
    if (!validated.success) throw new DraftError(400, 'INVALID_FILTER')
    const q = validated.data,
      now = new Date(),
      iso = now.toISOString(),
      db = this.db
    return transaction(db, () => {
      let id: string,
        offset = 0
      if (q.cursor) {
        const token = this.unseal(q.cursor)
        id = token.id
        offset = token.offset
      } else {
        if (!q.appId) throw new DraftError(400, 'INVALID_FILTER')
        requireScope(actor, q.appId, 'jobs:read')
        db.prepare('DELETE FROM job_list_snapshots WHERE expires_at<=?').run(
          iso,
        )
        const count = db
          .prepare('SELECT count(*) n FROM job_list_snapshots WHERE actor_id=?')
          .get(actor.id)
        if (Number(count?.n) >= 4) {
          // A first page with no continuation has no cursor to invalidate. Keep all replayable pages.
          const retired = db
            .prepare(
              `DELETE FROM job_list_snapshots WHERE id=(
            SELECT s.id FROM job_list_snapshots s WHERE s.actor_id=? AND NOT EXISTS(
              SELECT 1 FROM job_list_snapshot_rows r WHERE r.snapshot_id=s.id AND r.ordinal>=s.page_size)
            ORDER BY s.created_at,s.id LIMIT 1)`,
            )
            .run(actor.id)
          if (!retired.changes)
            throw new DraftError(429, 'SNAPSHOT_QUOTA_EXCEEDED')
        }
        id = randomUUID()
        const filters = JSON.stringify({
          appId: q.appId,
          state: q.state ?? null,
          search: q.search ?? null,
          mine: q.mine ?? null,
          sort: 'updatedAt DESC,draftId ASC',
        })
        db.prepare(
          'INSERT INTO job_list_snapshots VALUES(?,?,?,?,?,?,?,?,?)',
        ).run(
          id,
          actor.id,
          binary(q.appId),
          actor.authRevision,
          createHash('sha256').update(filters).digest('hex'),
          filters,
          q.limit ?? 50,
          iso,
          new Date(now.getTime() + 300000).toISOString(),
        )
        const sql = `SELECT ${draftColumns} FROM job_drafts WHERE app_id=? AND (? IS NULL OR created_by=?) AND (? IS NULL OR state=?) AND (? IS NULL OR instr(job_id,?)>0 OR instr(title,?)>0) ORDER BY updated_at DESC,draft_id LIMIT 10001`
        const add = db.prepare(
          'INSERT INTO job_list_snapshot_rows VALUES(?,?,?)',
        )
        let n = 0,
          bytes = 0
        for (const row of db
          .prepare(sql)
          .iterate(
            binary(q.appId),
            q.mine ?? null,
            actor.id,
            q.state ?? null,
            q.state ?? null,
            q.search ?? null,
            q.search ?? null,
            q.search ?? null,
          )) {
          const json = JSON.stringify(draftView.parse(row))
          bytes += Buffer.byteLength(json)
          if (n === 10000 || bytes > 16 * 1024 * 1024)
            throw new DraftError(413, 'SNAPSHOT_TOO_LARGE')
          add.run(id, n++, json)
        }
      }
      const s = db
        .prepare('SELECT * FROM job_list_snapshots WHERE id=?')
        .get(id)
      if (!s || String(s.expires_at) <= iso)
        throw new DraftError(410, 'CURSOR_EXPIRED')
      if (s.actor_id !== actor.id || s.auth_revision !== actor.authRevision)
        throw new DraftError(409, 'CURSOR_CONTEXT_MISMATCH')
      const f = JSON.parse(String(s.filters)) as {
        appId: string
        state: string | null
        search: string | null
        mine?: string | null
      }
      requireScope(actor, f.appId, 'jobs:read')
      if (
        (q.appId !== undefined && q.appId !== f.appId) ||
        (q.state !== undefined && q.state !== f.state) ||
        (q.mine !== undefined && q.mine !== f.mine) ||
        (q.search !== undefined && q.search !== f.search) ||
        (q.limit !== undefined && q.limit !== s.page_size)
      )
        throw new DraftError(409, 'CURSOR_CONTEXT_MISMATCH')
      const rows = db
        .prepare(
          'SELECT metadata FROM job_list_snapshot_rows WHERE snapshot_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?',
        )
        .all(id, offset, Number(s.page_size) + 1)
      const more = rows.length > Number(s.page_size)
      if (more) rows.pop()
      return {
        items: rows.map((r) => draftView.parse(JSON.parse(String(r.metadata)))),
        snapshotAt: String(s.created_at),
        snapshot: {
          id,
          createdAt: String(s.created_at),
          expiresAt: String(s.expires_at),
        },
        hasMore: more,
        ...(more ? { nextCursor: this.seal(id, offset + rows.length) } : {}),
        totalMatched: String(
          db
            .prepare(
              'SELECT count(*) n FROM job_list_snapshot_rows WHERE snapshot_id=?',
            )
            .get(id)?.n,
        ),
      }
    })
  }
}
