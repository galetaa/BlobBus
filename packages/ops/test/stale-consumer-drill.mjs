import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { LocalProcesses } from '../src/local-processes.ts'
import { root } from '../src/profile.ts'
import {
  createSqliteBackup,
  recoverSqliteBackup,
} from '../src/sqlite-recovery.ts'

const exec = promisify(execFile)
export async function redeliverToSurvivingConsumer(
  db,
  dir,
  readerEnv,
  publication,
  recovery,
) {
  const { base, key, appsDir, consumer } = recovery
  // Preserve the independent downstream installation at its committed high-water mark.
  const backup = await createSqliteBackup(appsDir, base, key)
  const restored = await recoverSqliteBackup(
    backup.path,
    backup.sha256,
    key,
    base,
  )
  const sqlite = join(restored.path, 'consumer.sqlite')
  const sub = consumer.subscriptionId
  const event = Buffer.from(publication.eventId.slice(2), 'hex')
  function localState() {
    const db = new DatabaseSync(sqlite, { readOnly: true })
    try {
      const records = db
        .prepare(
          `SELECT i.local_commit_id,j.state AS job,c.last_sequence,c.revision
        FROM inbox i JOIN jobs j ON j.subscription_id=i.subscription_id AND j.last_event_id=i.event_id
        JOIN local_cursors c ON c.subscription_id=i.subscription_id AND c.last_event_id=i.event_id
        WHERE i.event_id=? AND i.subscription_id=?`,
        )
        .all(event, sub)
      assert.equal(records.length, 1)
      const acks = db
        .prepare(
          `SELECT delivery_id,local_commit_id,state FROM ack_outbox
        WHERE event_id=? AND subscription_id=? ORDER BY id`,
        )
        .all(event, sub)
      return {
        effect: { ...records[0] },
        acks: acks.map((row) => ({ ...row })),
      }
    } finally {
      db.close()
    }
  }
  const before = localState()
  assert.equal(
    before.effect.local_commit_id,
    publication.consumer.localCommitId,
  )
  assert.equal(before.effect.job, 'CREATED')
  assert.equal(before.effect.last_sequence, '1')
  assert.equal(before.acks.length, 1)
  assert.equal(before.acks[0].state, 'ACKNOWLEDGED')
  const remote = async () =>
    (
      await db.query(
        `SELECT d.id AS delivery_id,d.state,c.last_acked_sequence,r.local_commit_id
    FROM reader.deliveries d JOIN reader.ack_receipts r ON r.delivery_id=d.id
    JOIN reader.subscription_lane_cursors c ON c.subscription_id=d.subscription_id AND c.lane_pk=d.lane_pk
    WHERE d.subscription_id=$1 AND d.event_id=$2`,
        [sub, event],
      )
    ).rows
  assert.deepEqual(await remote(), [])
  const authFile = join(dir, 'restored-delivery-auth.url')
  await writeFile(
    authFile,
    'postgresql://bb_recovered_auth@localhost/bb_drill?host=' +
      encodeURIComponent(dir),
    { mode: 0o600, flag: 'wx' },
  )
  const services = new LocalProcesses()
  try {
    const origin = await services.http(
      'restored-reader-api',
      join(root, 'apps/reader/dist/cli.js'),
      ['serve'],
      {
        ...readerEnv,
        BB_DELIVERY_AUTH_DB_URL_FILE: authFile,
        BB_BIND_HOST: '127.0.0.1',
        BB_PORT: '0',
      },
    )
    async function tick() {
      const { stdout } = await exec(
        process.execPath,
        [join(root, 'apps/demo-consumer/dist/cli.js'), 'tick'],
        {
          env: {
            PATH: process.env.PATH,
            BB_APP_MANIFEST_FILE: readerEnv.BB_APP_MANIFEST_FILE,
            BB_APP_MANIFEST_SHA256: readerEnv.BB_APP_MANIFEST_SHA256,
            BB_SCHEMA_DIR: readerEnv.BB_SCHEMA_DIR,
            BB_CONSUMER_SQLITE: sqlite,
            BB_READER_ORIGIN: origin,
            BB_SUBSCRIPTION_ID: sub,
            BB_CONSUMER_ID: consumer.consumerId,
            BB_CONSUMER_CAPACITY: '1',
            BB_CONSUMER_API_KEY_FILE: consumer.credentialFile,
          },
          timeout: 30000,
        },
      )
      return JSON.parse(stdout)
    }
    const first = await tick()
    assert.equal(first.received, 1)
    assert.equal(first.applied, 0)
    assert.equal(first.duplicates, 1)
    assert.equal(first.sent.acknowledged, 1)
    const after = localState()
    assert.deepEqual(after.effect, before.effect)
    assert.equal(after.acks.length, 2)
    const [oldAck, newAck] = after.acks
    assert.deepEqual(oldAck, before.acks[0])
    assert.notEqual(newAck.delivery_id, oldAck.delivery_id)
    assert.equal(newAck.state, 'ACKNOWLEDGED')
    assert.equal(newAck.local_commit_id, oldAck.local_commit_id)
    assert.deepEqual(await remote(), [
      {
        delivery_id: newAck.delivery_id,
        state: 'APPLIED',
        last_acked_sequence: '1',
        local_commit_id: newAck.local_commit_id,
      },
    ])
    const second = await tick()
    assert.equal(second.received, 0)
    assert.deepEqual(localState(), after)
    return {
      backupManifestSha256: backup.sha256,
      cutoff: backup.cutoff,
      subscriptionId: sub,
      eventId: publication.eventId,
      originalDeliveryId: oldAck.delivery_id,
      recoveredDeliveryId: newAck.delivery_id,
      localCommitId: newAck.local_commit_id,
      jobState: after.effect.job,
      localCursor: after.effect.last_sequence,
      cursorRevision: after.effect.revision,
      remoteCursor: '1',
      first,
      second,
    }
  } finally {
    await services.close()
  }
}
