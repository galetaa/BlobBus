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
    [join(process.env.BB_TEST_INSTALLED_ROOT || root, 'apps/reader/dist/cli.js'), 'provision-subscription'],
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

export async function observeBeforeFinality(state, reader, eventId, txHash) {
  const event = Buffer.from(eventId.slice(2), 'hex')
  const position = () => reader.query(
    `SELECT o.chain_state,o.eligible,o.number::text,c.last_number::text AS head,
      (SELECT count(*)::int FROM reader.ack_receipts a JOIN reader.deliveries d ON d.id=a.delivery_id
       WHERE d.event_id=o.event_id AND d.context_id=o.context_id) AS acknowledgements
     FROM reader.event_occurrence_states o JOIN reader.scan_cursors c USING(context_id)
     WHERE o.event_id=$1 AND o.tx_hash=decode($2,'hex')`, [event, txHash.slice(2)])
  const before = (await position()).rows[0]
  if (before?.chain_state !== 'INCLUDED') return null
  const db = new DatabaseSync(join(state.directory, 'apps', 'consumer.sqlite'), { readOnly: true })
  let local
  try {
    local = db.prepare(`SELECT (SELECT count(*) FROM inbox WHERE event_id=$id) AS inbox,
      (SELECT count(*) FROM jobs WHERE last_event_id=$id) AS jobs,
      (SELECT count(*) FROM local_cursors WHERE last_event_id=$id) AS cursors,
      (SELECT count(*) FROM ack_outbox WHERE event_id=$id) AS ackIntents`).get({ $id: event })
  } finally {
    db.close()
  }
  const after = (await position()).rows[0]
  if (after?.chain_state !== 'INCLUDED' || after.number !== before.number) return null
  assert.equal(before.eligible || after.eligible, false)
  assert.equal(before.acknowledgements + after.acknowledgements, 0)
  assert.deepEqual({ ...local }, { inbox: 0, jobs: 0, cursors: 0, ackIntents: 0 })
  return { observedAt: new Date().toISOString(), eventId, transactionHash: txHash, blockNumber: after.number,
    headBefore: before.head, headAfter: after.head, chainState: after.chain_state, eligible: after.eligible,
    local, remoteAckReceipts: after.acknowledgements }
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

// This disposable installation funds one transaction and one logical event.
export async function verifyPaidSettlement(
  state,
  eventId,
  transactionHash,
  expectedFamilyId,
) {
  const db = new pg.Client({
    connectionString: await readFile(
      join(state.credentials, 'publisher.url'),
      'utf8',
    ),
  })
  await db.connect()
  try {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      const { rows } = await db.query(
        `SELECT q.state,t.max_fee,t.tip,t.blob_fee, f.id AS family_id, f.resolution, r.gas_used,r.gas_price,r.blob_gas_used,r.blob_gas_price,r.actual_wei,
        b.total_wei,b.reserved_wei,b.finalized_wei,
        (SELECT sum(l.amount_wei)::text FROM publisher.budget_ledger l WHERE l.family_id=f.id AND l.kind='ACTUAL') AS charged
        FROM publisher.queue_items q JOIN publisher.nonce_families f ON f.batch_id=q.batch_id
        JOIN publisher.tx_attempts t ON t.family_id=f.id JOIN publisher.receipt_observations r ON r.attempt_id=t.id
        JOIN publisher.sender_budgets b ON b.account_id=f.signer_account_id AND b.context_id=f.context_id
        WHERE q.event_id=$1 AND t.tx_hash=$2 AND r.success AND r.canonical AND r.finalized`,
        [
          Buffer.from(eventId.slice(2), 'hex'),
          Buffer.from(transactionHash.slice(2), 'hex'),
        ],
      )
      if (rows.length) {
        assert.equal(rows.length, 1)
        const [r] = rows
        assert.equal(r.state, 'SETTLED')
        assert.equal(r.resolution, 'FINAL_SUCCESS')
        if (expectedFamilyId) assert.equal(r.family_id, expectedFamilyId)
        assert.equal(r.reserved_wei, '0')
        assert.equal(r.finalized_wei, r.actual_wei)
        assert.equal(r.charged, r.actual_wei)
        const execution = BigInt(r.gas_used) * BigInt(r.gas_price),
          blob = BigInt(r.blob_gas_used) * BigInt(r.blob_gas_price)
        assert.equal((execution + blob).toString(), r.actual_wei)
        assert.ok(
          BigInt(r.actual_wei) > 0n &&
            BigInt(r.actual_wei) <= BigInt(r.total_wei),
        )
        return {
          eventId,
          transactionHash,
          familyId: r.family_id,
          signedFeeCap: r.max_fee,
          signedTip: r.tip,
          signedBlobFeeCap: r.blob_fee,
          state: r.state,
          resolution: r.resolution,
          budgetWei: r.total_wei,
          reservedWei: r.reserved_wei,
          executionWei: execution.toString(),
          blobWei: blob.toString(),
          finalizedWei: r.actual_wei,
        }
      }
      await delay(400)
    }
    assert.fail('Publisher has not settled the canonical finalized receipt')
  } finally {
    await db.end()
  }
}
