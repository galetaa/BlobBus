import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import pg from 'pg'
import { formatApiKey } from '../../config/src/api-key.ts'
import { root } from '../src/profile.ts'

export async function provisionConsumer({
  state,
  base,
  profile,
  appId,
  context,
  ownerId,
}) {
  const spec = join(base, 'subscription.json')
  await writeFile(
    spec,
    JSON.stringify({
      appId,
      name: 'GPU verification',
      start: { mode: 'earliest' },
    }),
  )
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(root, 'apps/reader/dist/cli.js'), 'provision-subscription'],
    {
      env: {
        PATH: process.env.PATH,
        BB_READER_CONTEXT_ID: context,
        BB_MIGRATION_DB_URL_FILE: join(state.credentials, 'migrator.url'),
        BB_SUBSCRIPTION_FILE: spec,
        BB_APP_MANIFEST_FILE: profile.application.manifest,
        BB_APP_MANIFEST_SHA256: profile.application.sha256,
        BB_SCHEMA_DIR: profile.application.schemas,
      },
      timeout: 20000,
    },
  )
  const { subscriptionId } = JSON.parse(stdout)
  const keyId = randomUUID(),
    secret = randomBytes(32),
    credentialFile = join(base, 'consumer.key')
  const db = new pg.Client({
    connectionString: await readFile(
      join(state.credentials, 'control.url'),
      'utf8',
    ),
  })
  await db.connect()
  try {
    await db.query('BEGIN')
    await db.query(
      "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'consumer qualification','local-demo')",
      [keyId, createHash('sha256').update(secret).digest(), ownerId],
    )
    await db.query(
      "INSERT INTO control.delivery_grants SELECT $1,$2,$3,action FROM unnest(ARRAY['deliveries:consume','payload:read']) action",
      [keyId, Buffer.from(appId.slice(2), 'hex'), subscriptionId],
    )
    await db.query('COMMIT')
  } finally {
    await db.end()
  }
  await writeFile(credentialFile, formatApiKey(keyId, secret), { mode: 0o600 })
  return {
    subscriptionId,
    consumerId: randomUUID(),
    credentialFile,
    capacity: 1,
  }
}

export async function verifyConsumer(state, reader, sub, eventId, jobId) {
  const id = Buffer.from(eventId.slice(2), 'hex')
  const db = new DatabaseSync(
    join(state.directory, 'apps', 'consumer.sqlite'),
    { readOnly: true },
  )
  try {
    const applied =
      db.prepare(`SELECT i.local_commit_id,i.sequence,j.state AS job_state,c.last_sequence,a.state AS ack_state
      FROM inbox i JOIN jobs j ON j.subscription_id=i.subscription_id AND j.last_event_id=i.event_id
      JOIN local_cursors c ON c.subscription_id=i.subscription_id AND c.last_event_id=i.event_id
      JOIN ack_outbox a ON a.subscription_id=i.subscription_id AND a.event_id=i.event_id
      WHERE i.subscription_id=? AND i.event_id=? AND j.job_id=? AND a.state='ACKNOWLEDGED'`)
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      const rows = applied.all(sub, id, jobId)
      if (rows.length) {
        assert.equal(rows.length, 1)
        const [row] = rows
        assert.equal(row.sequence, '1')
        assert.equal(row.last_sequence, '1')
        assert.equal(row.job_state, 'CREATED')
        const remote = await reader.query(
          `SELECT r.local_commit_id,c.last_acked_sequence::text,d.state FROM reader.deliveries d JOIN reader.ack_receipts r ON r.delivery_id=d.id
          JOIN reader.subscription_lane_cursors c ON c.subscription_id=d.subscription_id AND c.lane_pk=d.lane_pk WHERE d.subscription_id=$1 AND d.event_id=$2`,
          [sub, id],
        )
        assert.deepEqual(remote.rows, [
          {
            local_commit_id: row.local_commit_id,
            last_acked_sequence: '1',
            state: 'APPLIED',
          },
        ])
        return {
          eventId,
          localCommitId: row.local_commit_id,
          localCursor: row.last_sequence,
          jobState: row.job_state,
          ackState: row.ack_state,
          remoteCursor: remote.rows[0].last_acked_sequence,
        }
      }
      await delay(400)
    }
    assert.fail(
      'Consumer commit and acknowledged reader cursor did not converge',
    )
  } finally {
    db.close()
  }
}
