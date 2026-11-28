import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { type ApplicationManifest } from '@blobbus/config'
import { sequenceSort } from '@blobbus/protocol'
import {
  ApplyFailure,
  applyDelivery,
  type ConsumerTransaction,
  type InboxDecision,
  type CheckedDelivery,
  type AckIntent,
  type ConsumerStoreAdapter,
} from '@blobbus/sdk'
import { transaction, verifyConsumer } from './database.js'
import { gpuProjection, laneKey } from './business.js'
import type { BusinessRepository, ConsumerProjection } from './projection.js'

const bytes = (hex: string) => Buffer.from(hex.slice(2), 'hex')
const zero = Buffer.alloc(32)
const same = (stored: unknown, value: Buffer) =>
  stored instanceof Uint8Array && value.equals(stored)
// DatabaseSync cannot wait for another connection in this event loop to COMMIT.
// Sequence writers to the same local file, including ACK updates from overlapping polls.
const writers = new Map<string, Promise<void>>()
function scheduleWrite<T>(path: string, work: () => Promise<T> | T) {
  const previous = writers.get(path) ?? Promise.resolve()
  const result = previous.then(work)
  const end = result.then(release, release)
  function release() {
    if (writers.get(path) === end) writers.delete(path)
  }
  writers.set(path, end)
  return result
}
function businessQuery<T>(work: () => T): T {
  try {
    return work()
  } catch (cause) {
    if (
      cause instanceof Error &&
      'code' in cause &&
      cause.code === 'ERR_SQLITE_ERROR'
    )
      throw new ApplyFailure('LOCAL_STORAGE_ERROR', 'BUSINESS_STORAGE_ERROR', {
        cause,
      })
    throw cause
  }
}
const effect = z.strictObject({
  kind: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  body: z.string().min(1),
})

export class ConsumerStore implements ConsumerStoreAdapter {
  readonly #path: string
  readonly #statements = new Map<string, StatementSync>()
  readonly #handler: ConsumerProjection['handler']
  readonly #version: string
  constructor(
    readonly db: DatabaseSync,
    readonly subscriptionId: string,
    readonly manifest: ApplicationManifest,
    projection: ConsumerProjection = gpuProjection,
  ) {
    z.uuid().parse(subscriptionId)
    verifyConsumer(db)
    const path = db.location()
    if (!path) throw new Error('DURABLE_CONSUMER_REQUIRED')
    this.#path = path
    this.#handler = projection.handler
    this.#version = z.string().min(1).max(128).parse(projection.version)
    for (const [name, sql] of Object.entries(projection.statements)) {
      if (!/^\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(sql))
        throw new Error('BUSINESS_QUERY_REQUIRED')
      this.#statements.set(name, db.prepare(sql))
    }
    transaction(db, () => {
      db.prepare(
        'INSERT INTO subscriptions VALUES(?,?) ON CONFLICT DO NOTHING',
      ).run(subscriptionId, manifest.digest)
      if (
        db
          .prepare('SELECT manifest_digest FROM subscriptions WHERE id=?')
          .get(subscriptionId)?.manifest_digest !== manifest.digest
      )
        throw new Error('SUBSCRIPTION_MANIFEST_MISMATCH')
    })
  }
  apply(input: unknown) {
    return applyDelivery(
      input,
      this.manifest,
      this,
      this.#version,
      this.#handler,
    )
  }
  withTransaction<T>(
    checked: CheckedDelivery,
    work: (tx: ConsumerTransaction<BusinessRepository>) => Promise<T>,
  ) {
    const { db, subscriptionId: sub } = this
    return scheduleWrite(this.#path, async () => {
      const { item } = checked,
        e = item.event,
        lane = laneKey(e),
        id = bytes(item.eventId)
      const now = new Date().toISOString()
      db.exec('BEGIN IMMEDIATE')
      let active = true
      const check = () => {
        if (!active || !db.isTransaction)
          throw new Error('CONSUMER_TRANSACTION_CLOSED')
      }
      const statement = (name: string) => {
        check()
        const stmt = this.#statements.get(name)
        if (!stmt) throw new Error('UNKNOWN_BUSINESS_STATEMENT')
        return stmt
      }
      try {
        const result = await work({
          subscriptionId: sub,
          business: {
            run: (name, ...args) =>
              businessQuery(() => statement(name).run(...args).changes),
            get: (name, ...args) =>
              businessQuery(() => statement(name).get(...args)),
          },
          stage: (version) => {
            check()
            return this.stage(checked, lane, now, version)
          },
          advanceCursor: () => {
            check()
            db.prepare(
              `INSERT INTO local_cursors VALUES(?,?,?,?,1) ON CONFLICT(subscription_id,lane_key)
               DO UPDATE SET last_sequence=excluded.last_sequence,last_event_id=excluded.last_event_id,revision=revision+1`,
            ).run(sub, lane, e.sequence, id)
            db.prepare(
              "UPDATE lane_issues SET resolved_at=? WHERE subscription_id=? AND event_id=? AND kind='BLOCKED_GAP' AND resolved_at IS NULL",
            ).run(now, sub, id)
          },
          enqueueAck: (commitId) => {
            check()
            this.enqueueAck(item, commitId, now)
          },
          enqueueExternalEffect: (input) => {
            check()
            const { kind, body } = effect.parse(input)
            businessQuery(() =>
              db
                .prepare(
                  'INSERT INTO effect_outbox(subscription_id,event_id,command_key,body) VALUES(?,?,?,?)',
                )
                .run(
                  sub,
                  id,
                  sub + '/' + item.eventId.slice(2) + '/' + kind,
                  body,
                ),
            )
          },
        })
        active = false
        try {
          db.exec('COMMIT')
        } catch (error) {
          if (!db.isTransaction)
            throw new Error('COMMIT_OUTCOME_UNKNOWN', { cause: error })
          throw error
        }
        return result
      } finally {
        active = false
        if (db.isTransaction) db.exec('ROLLBACK')
      }
    })
  }
  private stage(
    checked: CheckedDelivery,
    lane: string,
    instant: string,
    version: string,
  ): InboxDecision {
    const db = this.db,
      sub = this.subscriptionId,
      { item } = checked,
      e = item.event
    const id = bytes(item.eventId),
      previous = bytes(e.previousEventId),
      payload = bytes(e.payload)
    const envelope = JSON.stringify(e)
    const pos = db
      .prepare(
        'SELECT * FROM inbox WHERE subscription_id=? AND lane_key=? AND sequence=?',
      )
      .get(sub, lane, e.sequence)
    const cursor = db
      .prepare(
        'SELECT last_event_id,last_sequence FROM local_cursors WHERE subscription_id=? AND lane_key=?',
      )
      .get(sub, lane)
    const head = cursor
      ? Buffer.from(z.instanceof(Uint8Array).parse(cursor.last_event_id))
      : zero
    const next = BigInt(String(cursor?.last_sequence ?? '0')) + 1n,
      seq = BigInt(e.sequence)
    function issue(kind: 'BLOCKED_CONFLICT' | 'BLOCKED_GAP', related: Buffer) {
      db.prepare(
        `INSERT INTO lane_issues(subscription_id,lane_key,sequence,event_id,kind,related_event_id,envelope_json,observed_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      ).run(sub, lane, e.sequence, id, kind, related, envelope, instant)
      return { state: kind }
    }
    if (pos && !same(pos.event_id, id))
      return issue(
        'BLOCKED_CONFLICT',
        Buffer.from(z.instanceof(Uint8Array).parse(pos.event_id)),
      )
    if (
      db
        .prepare(
          "SELECT 1 FROM lane_issues WHERE subscription_id=? AND lane_key=? AND kind='BLOCKED_CONFLICT' AND resolved_at IS NULL",
        )
        .get(sub, lane)
    )
      return { state: 'BLOCKED_CONFLICT' }
    let commitId: string
    if (pos) {
      if (
        !same(pos.payload, payload) ||
        !same(pos.previous_event_id, previous) ||
        seq >= next
      )
        throw new Error('INBOX_INCONSISTENT')
      commitId = String(pos.local_commit_id)
    } else {
      // A previously delivered out-of-order candidate is signed evidence too.
      const rival = db
        .prepare(
          "SELECT event_id FROM lane_issues WHERE subscription_id=? AND lane_key=? AND sequence=? AND event_id<>? AND kind='BLOCKED_GAP'",
        )
        .get(sub, lane, e.sequence, id)
      if (rival)
        return issue(
          'BLOCKED_CONFLICT',
          Buffer.from(z.instanceof(Uint8Array).parse(rival.event_id)),
        )
      if (seq > next) return issue('BLOCKED_GAP', head)
      if (seq < next) throw new Error('INBOX_MISSING')
      if (!head.equals(previous)) return issue('BLOCKED_CONFLICT', head)
      commitId = randomUUID()
      db.prepare('INSERT INTO inbox VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        sub,
        id,
        lane,
        item.laneId,
        e.sequence,
        sequenceSort(e.sequence),
        previous,
        payload,
        bytes(e.signature),
        envelope,
        instant,
        commitId,
        version,
      )
    }
    return { state: pos ? 'DUPLICATE' : 'NEW', commitId }
  }
  private enqueueAck(
    item: CheckedDelivery['item'],
    commitId: string,
    instant: string,
  ) {
    const db = this.db,
      sub = this.subscriptionId,
      id = bytes(item.eventId)
    const digest = createHash('sha256').update(item.leaseToken).digest()
    const old = db
      .prepare(
        'SELECT event_id FROM ack_outbox WHERE subscription_id=? AND delivery_id=? LIMIT 1',
      )
      .get(sub, item.deliveryId)
    if (old && !same(old.event_id, id))
      throw new ApplyFailure('VALIDATION_FAILED', 'DELIVERY_EVENT_CHANGED')
    db.prepare(
      `INSERT INTO ack_outbox(subscription_id,delivery_id,token_hash,lease_token,event_id,local_commit_id,state,created_at)
      VALUES(?,?,?,?,?,?,'PENDING',?) ON CONFLICT(subscription_id,delivery_id,token_hash) DO NOTHING`,
    ).run(sub, item.deliveryId, digest, item.leaseToken, id, commitId, instant)
  }
  pending(limit: number) {
    z.number().int().min(1).max(500).parse(limit)
    if (!this.db.isTransaction) return this.readPending(this.db, limit)
    // A concurrent flush may only see ACK intents committed before this transaction.
    const reader = new DatabaseSync(this.#path, { readOnly: true })
    try {
      return this.readPending(reader, limit)
    } finally {
      reader.close()
    }
  }
  private readPending(db: DatabaseSync, limit: number) {
    return db
      .prepare(
        `SELECT a.id,a.delivery_id,a.lease_token,a.local_commit_id,i.sequence,i.lane_id,i.event_id FROM ack_outbox a
      JOIN inbox i ON i.subscription_id=a.subscription_id AND i.event_id=a.event_id WHERE a.subscription_id=? AND a.state='PENDING' AND a.retry_at_ms<=? ORDER BY a.retry_at_ms,a.id LIMIT ?`,
      )
      .all(this.subscriptionId, Date.now(), limit)
      .map(
        (row) =>
          ({
            id: Number(row.id),
            deliveryId: String(row.delivery_id),
            leaseToken: String(row.lease_token),
            localCommitId: String(row.local_commit_id),
            sequence: String(row.sequence),
            laneId: String(row.lane_id),
            eventId:
              '0x' +
              Buffer.from(
                z.instanceof(Uint8Array).parse(row.event_id),
              ).toString('hex'),
          }) satisfies AckIntent & { id: number },
      )
  }
  private writeAck(work: () => void) {
    if (writers.has(this.#path)) return scheduleWrite(this.#path, work)
    work()
  }
  defer(id: number) {
    return this.writeAck(() => {
      this.db
        .prepare(
          "UPDATE ack_outbox SET failures=failures+1,retry_at_ms=?+min(60000,1000*(1 << min(6,failures))) WHERE id=? AND subscription_id=? AND state='PENDING'",
        )
        .run(Date.now(), id, this.subscriptionId)
    })
  }
  settle(id: number, state: 'ACKNOWLEDGED' | 'STALE') {
    return this.writeAck(() => {
      this.db
        .prepare(
          "UPDATE ack_outbox SET state=?,settled_at=?,lease_token=NULL WHERE id=? AND subscription_id=? AND state='PENDING'",
        )
        .run(state, new Date().toISOString(), id, this.subscriptionId)
    })
  }
}
