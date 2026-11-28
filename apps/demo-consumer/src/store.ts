import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { type ApplicationManifest } from '@blobbus/config'
import { sequenceSort } from '@blobbus/protocol'
import {
  ApplyFailure,
  verifyDelivery,
  type CheckedDelivery,
  type AckIntent,
  type ConsumerStoreAdapter,
} from '@blobbus/sdk'
import { transaction } from './database.js'
import { applyJob } from './business.js'

const bytes = (hex: string) => Buffer.from(hex.slice(2), 'hex')
const zero = Buffer.alloc(32)
const same = (stored: unknown, value: Buffer) =>
  stored instanceof Uint8Array && value.equals(stored)
export class ConsumerStore implements ConsumerStoreAdapter {
  constructor(
    readonly db: DatabaseSync,
    readonly subscriptionId: string,
    readonly manifest: ApplicationManifest,
  ) {
    z.uuid().parse(subscriptionId)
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
  async apply(input: unknown) {
    let checked: CheckedDelivery
    try {
      checked = await verifyDelivery(input, this.subscriptionId, this.manifest)
    } catch {
      throw new ApplyFailure('VALIDATION_FAILED', 'DELIVERY_VALIDATION_FAILED')
    }
    const result = transaction(this.db, () => this.commit(checked))
    if (result === 'BLOCKED_CONFLICT' || result === 'BLOCKED_GAP')
      throw new ApplyFailure('VALIDATION_FAILED', result)
    return result
  }
  private commit(checked: CheckedDelivery) {
    const db = this.db,
      sub = this.subscriptionId,
      { item } = checked,
      e = item.event
    const lane = JSON.stringify([
      e.chainId,
      e.registry,
      e.appId,
      e.producer,
      e.producerEpoch,
      e.streamId,
    ])
    const id = bytes(item.eventId),
      previous = bytes(e.previousEventId),
      payload = bytes(e.payload)
    const instant = new Date().toISOString(),
      envelope = JSON.stringify(e)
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
      return kind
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
      return 'BLOCKED_CONFLICT'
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
        'gpu-v1',
      )
      try {
        applyJob(db, sub, lane, checked)
      } catch (error) {
        if (
          error instanceof Error &&
          [
            'INVALID_JOB_TRANSITION',
            'JOB_ALREADY_EXISTS',
            'UNSUPPORTED_JOB_EVENT',
          ].includes(error.message)
        )
          throw new ApplyFailure('TRANSIENT_HANDLER_ERROR', error.message)
        throw error
      }
      db.prepare(
        `INSERT INTO local_cursors VALUES(?,?,?,?,1) ON CONFLICT(subscription_id,lane_key)
        DO UPDATE SET last_sequence=excluded.last_sequence,last_event_id=excluded.last_event_id,revision=revision+1`,
      ).run(sub, lane, e.sequence, id)
      db.prepare(
        "UPDATE lane_issues SET resolved_at=? WHERE subscription_id=? AND event_id=? AND kind='BLOCKED_GAP' AND resolved_at IS NULL",
      ).run(instant, sub, id)
    }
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
    return pos ? 'DUPLICATE' : 'APPLIED'
  }
  pending(limit: number) {
    z.number().int().min(1).max(500).parse(limit)
    return this.db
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
  defer(id: number) {
    this.db
      .prepare(
        "UPDATE ack_outbox SET failures=failures+1,retry_at_ms=?+min(60000,1000*(1 << min(6,failures))) WHERE id=? AND subscription_id=? AND state='PENDING'",
      )
      .run(Date.now(), id, this.subscriptionId)
  }
  settle(id: number, state: 'ACKNOWLEDGED' | 'STALE') {
    this.db
      .prepare(
        "UPDATE ack_outbox SET state=?,settled_at=?,lease_token=NULL WHERE id=? AND subscription_id=? AND state='PENDING'",
      )
      .run(state, new Date().toISOString(), id, this.subscriptionId)
  }
}
