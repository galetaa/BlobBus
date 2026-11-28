import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readApplication } from '../../config/dist/files.js'
import { ReaderClient } from '../../sdk/dist/index.js'
import {
  ConsumerStore,
  openConsumer,
  migrateConsumer,
} from '../../../apps/demo-consumer/dist/index.js'
import { provisionConsumer } from './consumer-qualification.mjs'

// A separate subscription and SQLite store observe the transaction already funded by the qualification.
export async function verifyPrivateDeliveryReplay({
  state,
  base,
  profile,
  appId,
  context,
  ownerId,
  readerOrigin,
  origin,
  cookie,
  csrf,
  eventId,
  readerDb,
}) {
  const work = await mkdtemp(join(base, 'dlq-'))
  const access = await provisionConsumer({
    state,
    base: work,
    profile,
    appId,
    context,
    ownerId,
  })
  const client = new ReaderClient(
    readerOrigin,
    await readFile(access.credentialFile, 'utf8'),
    access.subscriptionId,
  )
  const manifest = readApplication(
    profile.application.manifest,
    profile.application.sha256,
    profile.application.schemas,
  )
  const sqlite = join(work, 'consumer.sqlite')
  migrateConsumer(sqlite)
  const open = () =>
    new ConsumerStore(openConsumer(sqlite), access.subscriptionId, manifest)
  const claim = async () => {
    const until = Date.now() + 80000
    while (Date.now() < until) {
      const [item] = await client.poll(access.consumerId, 1, 5000)
      if (item) {
        assert.equal(item.eventId, eventId)
        return item
      }
    }
    assert.fail('Expected the next eligible lease for the replay drill')
  }
  const original = await claim()
  const first = open()
  try {
    assert.equal(await first.apply(original), 'APPLIED')
  } finally {
    first.db.close()
  }
  // Leave the first ACK unsent. The real 30-second lease expires on reader's clock.
  await delay(
    Math.max(0, Date.parse(original.leaseExpiresAt) - Date.now() + 100),
  )
  for (let attempt = 2; attempt <= 10; attempt++) {
    const delivery = await claim()
    assert.equal(delivery.deliveryId, original.deliveryId)
    assert.equal(delivery.attemptNumber, attempt)
    const result = await client.nack(delivery, 'LOCAL_STORAGE_ERROR')
    assert.equal(result.state, attempt === 10 ? 'DLQ' : 'RETRY')
    if (result.nextAttemptAt)
      await delay(
        Math.max(0, Date.parse(result.nextAttemptAt) - Date.now() + 50),
      )
  }
  const history = await readerDb.query(
    `SELECT reason_code,count(*)::integer AS attempts FROM reader.delivery_failures WHERE delivery_id=$1 GROUP BY reason_code ORDER BY reason_code`,
    [original.deliveryId],
  )
  assert.deepEqual(history.rows, [
    { reason_code: 'LEASE_EXPIRED', attempts: 1 },
    { reason_code: 'LOCAL_STORAGE_ERROR', attempts: 9 },
  ])
  const url =
    origin +
    '/bff/v1/subscriptions/' +
    access.subscriptionId +
    '/dlq/' +
    original.deliveryId +
    '/replays'
  const key = randomUUID(),
    body = JSON.stringify({ reason: 'Повтор после проверки локальной SQLite' })
  const send = async () => {
    const response = await globalThis.fetch(url, {
      method: 'POST',
      headers: {
        cookie,
        origin,
        'x-csrf-token': csrf,
        'idempotency-key': key,
        'content-type': 'application/json',
      },
      body,
    })
    return { status: response.status, op: await response.json() }
  }
  const queued = await send()
  assert.equal(queued.status, 202)
  assert.equal(queued.op.status, 'PENDING')
  const until = Date.now() + 30000
  let receipt
  while (Date.now() < until) {
    const response = await globalThis.fetch(origin + queued.op.statusUrl, {
      headers: { cookie },
    })
    assert.equal(response.status, 200)
    receipt = await response.json()
    if (receipt.finishedAt) break
    await delay(500)
  }
  assert.equal(receipt?.status, 'SUCCEEDED')
  assert.equal(receipt.eventId, eventId)
  assert.equal(receipt.result.replayGeneration, 1)
  const duplicate = await send()
  assert.equal(duplicate.status, 200)
  assert.deepEqual(duplicate.op, receipt)
  const cursor = async () =>
    (
      await readerDb.query(
        'SELECT last_acked_sequence FROM reader.subscription_lane_cursors WHERE subscription_id=$1',
        [access.subscriptionId],
      )
    ).rows[0].last_acked_sequence
  assert.equal(await cursor(), '0')
  const repeated = await claim()
  assert.deepEqual(repeated.event, original.event)
  assert.equal(repeated.replayGeneration, 1)
  assert.equal(repeated.attemptNumber, 1)
  const recovered = open()
  try {
    assert.equal(await recovered.apply(repeated), 'DUPLICATE')
    const [stale, fresh] = recovered.pending(2)
    assert.equal(stale.localCommitId, fresh.localCommitId)
    await assert.rejects(client.acknowledge(stale), /LEASE_STALE/)
    recovered.settle(stale.id, 'STALE')
    const ack = await client.acknowledge(fresh)
    recovered.settle(fresh.id, 'ACKNOWLEDGED')
    assert.equal(await cursor(), '1')
    assert.equal(
      recovered.db.prepare('SELECT count(*) AS n FROM jobs').get().n,
      1,
    )
    assert.equal(
      recovered.db.prepare('SELECT count(*) AS n FROM inbox').get().n,
      1,
    )
    return {
      eventId,
      subscriptionId: access.subscriptionId,
      deliveryId: original.deliveryId,
      failures: history.rows,
      receipt,
      occurrence: original.eligibility.occurrence,
      consumerResult: 'DUPLICATE',
      localJobs: 1,
      localInboxRows: 1,
      remoteCursorBeforeAck: '0',
      freshAck: ack,
      remoteCursorAfterAck: '1',
    }
  } finally {
    recovered.db.close()
  }
}
