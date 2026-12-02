import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { parseExactJson, publishEventSchema, verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { migrateConsumer, verifyConsumer } from '../../../apps/demo-consumer/src/database.ts'
import { gpuProjection, laneKey } from '../../../apps/demo-consumer/src/business.ts'
import { canonical } from './operations-plans.ts'
import { Failure } from './failure.ts'

const hex = (value: SQLOutputValue | undefined) => '0x' + Buffer.from(z.instanceof(Uint8Array).parse(value)).toString('hex')
const zero = '0x' + '00'.repeat(32)
function rowKey(row: Record<string, SQLOutputValue>) {
  return canonical(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? hex(value) : value])))
}
function compareTable(actual: DatabaseSync, expected: DatabaseSync, table: 'jobs' | 'local_cursors', order: string) {
  const a = actual.prepare('SELECT * FROM ' + table + ' ORDER BY ' + order).iterate()
  const b = expected.prepare('SELECT * FROM ' + table + ' ORDER BY ' + order).iterate()
  let rows = 0
  try {
    for (;;) {
      const left = a.next(), right = b.next()
      if (left.done || right.done) {
        if (Boolean(left.done) !== Boolean(right.done)) throw new Failure(6, 'CONSUMER_PROJECTION_MISMATCH')
        return rows
      }
      if (rowKey(left.value) !== rowKey(right.value)) throw new Failure(6, 'CONSUMER_PROJECTION_MISMATCH')
      rows++
    }
  } finally { a.return?.(); b.return?.() }
}

/** Replays signed inbox events into an isolated current GPU projection, never into the restored target. */
export async function verifyRecoveredConsumer(file: string, manifest: ApplicationManifest, requested: readonly string[]) {
  const temporary = await mkdtemp(join(tmpdir(), 'bb-consumer-verify-'))
  let actual: DatabaseSync | undefined, expected: DatabaseSync | undefined
  try {
    await copyFile(file, join(temporary, 'consumer.sqlite'))
    actual = new DatabaseSync(join(temporary, 'consumer.sqlite'), { readOnly: true })
    actual.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    verifyConsumer(actual)
    if (actual.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' || actual.prepare('PRAGMA foreign_key_check').get())
      throw new Failure(6, 'SQLITE_INTEGRITY_FAILED')
    const subscriptions = actual.prepare('SELECT id,manifest_digest FROM subscriptions ORDER BY id').all()
    if (subscriptions.some(row => row.manifest_digest !== manifest.digest) ||
        canonical(subscriptions.map(row => row.id)) !== canonical([...requested].sort()))
      throw new Failure(6, 'RECOVERY_SUBSCRIPTION_SCOPE_MISMATCH')
    const projectionPath = join(temporary, 'projection.sqlite')
    migrateConsumer(projectionPath)
    expected = new DatabaseSync(projectionPath)
    expected.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; BEGIN')
    for (const row of subscriptions) expected.prepare('INSERT INTO subscriptions VALUES(?,?)').run(row.id!, row.manifest_digest!)
    const insert = expected.prepare('INSERT INTO inbox VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    const advance = expected.prepare(`INSERT INTO local_cursors VALUES(?,?,?,?,1) ON CONFLICT(subscription_id,lane_key)
      DO UPDATE SET last_sequence=excluded.last_sequence,last_event_id=excluded.last_event_id,revision=revision+1`)
    const statements = new Map(Object.entries(gpuProjection.statements).map(([name, sql]) => [name, expected!.prepare(sql)]))
    const heads = new Map<string, { sequence: bigint; eventId: string; laneId: string }>()
    let inbox = 0
    for (const row of actual.prepare('SELECT * FROM inbox ORDER BY subscription_id,lane_key,sequence_sort').iterate()) {
      if (row.handler_version !== gpuProjection.version) throw new Failure(5, 'RECOVERY_HANDLER_VERSION_UNSUPPORTED')
      const envelope = publishEventSchema.parse(parseExactJson(Buffer.from(z.string().parse(row.envelope_json)), 131072))
      const checked = await verifyEnvelope(envelope, manifest)
      if (!checked.valid || checked.event.eventId !== hex(row.event_id) || checked.event.laneId !== row.lane_id ||
          envelope.sequence !== row.sequence || envelope.previousEventId !== hex(row.previous_event_id) ||
          envelope.payload !== hex(row.payload) || envelope.signature !== hex(row.signature) || laneKey(envelope) !== row.lane_key)
        throw new Failure(6, 'CONSUMER_INBOX_INVALID')
      const key = String(row.subscription_id) + '/' + checked.event.laneId, previous = heads.get(key)
      if (BigInt(envelope.sequence) !== (previous?.sequence ?? 0n) + 1n || envelope.previousEventId !== (previous?.eventId ?? zero))
        throw new Failure(6, 'CONSUMER_INBOX_PREFIX_INVALID')
      insert.run(...['subscription_id','event_id','lane_key','lane_id','sequence','sequence_sort','previous_event_id','payload','signature',
        'envelope_json','committed_at','local_commit_id','handler_version'].map(name => row[name]!))
      await gpuProjection.handler(Object.freeze({ ...envelope, eventId: checked.event.eventId, laneId: checked.event.laneId }), {
        subscriptionId: String(row.subscription_id),
        business: {
          run(name, ...values) { const statement = statements.get(name); if (!statement) throw new Error('UNKNOWN_BUSINESS_STATEMENT'); return statement.run(...values).changes },
          get(name, ...values) { const statement = statements.get(name); if (!statement) throw new Error('UNKNOWN_BUSINESS_STATEMENT'); return statement.get(...values) },
        },
        enqueueExternalEffect() { throw new Failure(5, 'RECOVERY_EXTERNAL_EFFECT_REQUIRES_RECONCILIATION') },
      })
      advance.run(row.subscription_id!, row.lane_key!, row.sequence!, row.event_id!)
      heads.set(key, { sequence: BigInt(envelope.sequence), eventId: checked.event.eventId, laneId: checked.event.laneId })
      inbox++
    }
    const jobs = compareTable(actual, expected, 'jobs', 'subscription_id,app_id,job_id')
    const cursors = compareTable(actual, expected, 'local_cursors', 'subscription_id,lane_key')
    expected.exec('ROLLBACK'); expected.close(); expected = undefined
    const effects = actual.prepare('SELECT state,CAST(count(*) AS TEXT) AS count FROM effect_outbox GROUP BY state ORDER BY state').all()
    const unsettledEffects = effects.some(row => row.state !== 'CONFIRMED')
    const acknowledgements = actual.prepare('SELECT state,CAST(count(*) AS TEXT) AS count FROM ack_outbox GROUP BY state ORDER BY state').all()
    const db = actual
    return { db, heads, result: { subscriptions: requested, inbox: String(inbox), jobs: String(jobs), cursors: String(cursors),
      signedInboxVerified: true, businessProjectionReplayed: gpuProjection.version, effects, unsettledEffects, acknowledgements },
      async close() { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); await rm(temporary, { recursive: true, force: true }) } }
  } catch (error) {
    if (expected?.isTransaction) expected.exec('ROLLBACK')
    expected?.close()
    if (actual?.isTransaction) actual.exec('ROLLBACK')
    actual?.close()
    await rm(temporary, { recursive: true, force: true })
    throw error
  }
}
