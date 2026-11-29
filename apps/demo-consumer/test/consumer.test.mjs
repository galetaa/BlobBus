import { formatApiKey } from '@blobbus/config/api-key'
import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import { verifyEnvelope, sha256Hex } from '@blobbus/config'
import { migrateConsumer } from '../dist/index.js'
import {
  signFixture,
  expectedProjection,
  projectionDigest,
  businessColumns,
} from '../../demo-producer/test/a2-fixture.mjs'
import { events, manifest, expected, root, open, delivery } from './support.mjs'
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-inbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'consumer.sqlite')
  migrateConsumer(path)
  migrateConsumer(path)
  return path
}
test('SIGKILL after a job insert rolls back; after COMMIT inbox/ACK intent survive and redelivery reuses commitId', async (t) => {
  const path = database(t)
  const kill = (phase) => {
    const r = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('crash.mjs', import.meta.url)), path, phase],
      { timeout: 10000 },
    )
    assert.equal(r.signal, 'SIGKILL', r.stderr.toString())
  }
  const counts = (store) =>
    ['inbox', 'jobs', 'local_cursors', 'ack_outbox'].map(
      (table) => store.db.prepare('SELECT count(*) n FROM ' + table).get().n,
    )
  kill('before')
  let store = open(path)
  assert.deepEqual(counts(store), [0, 0, 0, 0])
  store.db.close()
  kill('after')
  store = open(path)
  t.after(() => store.db.close())
  assert.deepEqual(counts(store), [1, 1, 1, 1])
  const [first] = store.pending(4),
    replay = await delivery(events[0])
  replay.deliveryId = first.deliveryId
  assert.equal(await store.apply(replay), 'DUPLICATE')
  assert.deepEqual(counts(store), [1, 1, 1, 2])
  const second = store.pending(4)[1]
  assert.equal(second.localCommitId, first.localCommitId)
  store.settle(first.id, 'STALE')
  store.settle(second.id, 'ACKNOWLEDGED')
  assert.deepEqual(store.pending(4), [])
  assert.equal(
    store.db
      .prepare(
        'SELECT count(*) n FROM ack_outbox WHERE lease_token IS NOT NULL',
      )
      .get().n,
    0,
  )
})
test('T-REL-016: SQLITE_FULL during ACK intent rolls back the whole delivery and permits redelivery', async (t) => {
  const { consumeOnce } = await import('@blobbus/sdk')
  const path = database(t)
  let store = open(path)
  t.after(() => store.db.close())
  const [first, next] = await Promise.all([events[0], events[6]].map(delivery))
  let item = first
  const acks = []
  const nacks = []
  const reader = {
    subscriptionId: first.subscriptionId,
    poll: async () => [item],
    acknowledge: async (intent) => {
      assert.equal(store.db.isTransaction, false)
      acks.push([intent.eventId, intent.localCommitId])
    },
    nack: async (ref, reason) => nacks.push([ref.deliveryId, reason]),
  }
  const tick = () => consumeOnce(store, reader, randomUUID(), 1)
  assert.equal((await tick()).applied, 1)
  const snapshot = () =>
    ['inbox', 'jobs', 'local_cursors', 'ack_outbox'].map((table) =>
      store.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all(),
    )
  const previous = snapshot()
  store.db.exec('CREATE TABLE capacity_probe (padding BLOB)')
  // Grow this disposable database only after the business effect, cursor and
  // ACK intent have been written, before the surrounding transaction commits.
  const pages = store.db.prepare('PRAGMA page_count').get().page_count
  store.db.exec('PRAGMA max_page_count=' + pages)
  assert.equal(
    store.db.prepare('PRAGMA max_page_count').get().max_page_count,
    pages,
  )
  store.db.exec(`
    CREATE TEMP TRIGGER exhaust_capacity AFTER INSERT ON ack_outbox BEGIN
      INSERT INTO capacity_probe VALUES(zeroblob(1048576));
    END`)
  item = next
  await assert.rejects(store.apply(item), { errcode: 13 })
  assert.equal((await tick()).rejected, 1)
  assert.deepEqual(nacks, [[next.deliveryId, 'LOCAL_STORAGE_ERROR']])
  assert.deepEqual(acks.map(([id]) => id), [first.eventId])
  assert.deepEqual(snapshot(), previous)
  store.db.close()
  store = open(path)
  assert.deepEqual(snapshot(), previous)
  assert.equal((await tick()).applied, 1)
  item = { ...next, leaseToken: randomBytes(32).toString('base64url') }
  assert.equal((await tick()).duplicates, 1)
  assert.deepEqual(acks.map(([id]) => id), [
    first.eventId,
    next.eventId,
    next.eventId,
  ])
  assert.equal(acks[1][1], acks[2][1])
  assert.equal(store.db.prepare('SELECT count(*) n FROM inbox').get().n, 2)
  assert.equal(
    store.db.prepare('SELECT last_sequence FROM local_cursors').get().last_sequence,
    '2',
  )
})
test('Pinned 60 envelopes produce exactly six continuous local cursors and independently expected GPU jobs', async (t) => {
  assert.equal(
    sha256Hex(readFileSync(new URL('events.json', root))),
    expected.eventsSha256,
  )
  const store = open(database(t))
  t.after(() => store.db.close())
  const ids = new Set()
  for (const event of events) {
    const item = await delivery(event)
    ids.add(item.eventId)
    assert.equal(await store.apply(item), 'APPLIED')
  }
  const rows = store.db
    .prepare('SELECT ' + businessColumns + ' FROM jobs ORDER BY job_id')
    .all()
    .map(Object.values)
  assert.deepEqual(rows, expectedProjection())
  assert.equal(projectionDigest(rows), expected.businessSha256)
  assert.equal(ids.size, expected.uniqueEvents)
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM local_cursors WHERE last_sequence='10'")
      .get().n,
    6,
  )
  assert.equal(store.db.prepare('SELECT count(*) n FROM inbox').get().n, 60)
  assert.equal(
    store.db
      .prepare('SELECT sum(CAST(consumed_units AS INTEGER)) units FROM jobs')
      .get().units,
    18,
  )
})
test('Eligibility, gaps, competing signed positions and invalid business transitions preserve the local cursor', async (t) => {
  const store = open(database(t))
  t.after(() => store.db.close())
  const first = await delivery(events[0]),
    second = await delivery(events[6])
  for (const mutate of [
    (d) => (d.eligibility.occurrence.chainState = 'INCLUDED'),
    (d) => (d.eligibility.occurrence.availability = 'UNAVAILABLE'),
    (d) => (d.event.payload = '0x42'),
    (d) => (d.payloadHash = d.laneId),
    (d) => d.eligibility.manifestVersion++,
    (d) => (d.event.chainId = '99'),
  ]) {
    const bad = JSON.parse(JSON.stringify(first))
    mutate(bad)
    await assert.rejects(store.apply(bad), /DELIVERY_VALIDATION_FAILED/)
  }
  await assert.rejects(store.apply(second), /BLOCKED_GAP/)
  assert.equal(store.db.prepare('SELECT count(*) n FROM ack_outbox').get().n, 0)
  await store.apply(first)
  const sig = async (event, patch) => {
    const e = { ...event, ...patch }
    delete e.expectedEventId
    const invalid = await verifyEnvelope(e, manifest)
    assert.equal(invalid.valid, false)
    e.signature = await signFixture(e.producer, invalid.eventId)
    return delivery(e)
  }
  const payload = JSON.parse(Buffer.from(events[6].payload.slice(2), 'hex'))
  payload.executorId = 'different'
  const wrong = await sig(events[6], {
    payload: '0x' + Buffer.from(JSON.stringify(payload)).toString('hex'),
  })
  await assert.rejects(store.apply(wrong), /BLOCKED_CONFLICT/)
  assert.equal(
    store.db.prepare('SELECT last_sequence FROM local_cursors').get()
      .last_sequence,
    '1',
  )
  const rival = await sig(events[0], { createdAtMs: '12345' })
  await assert.rejects(store.apply(rival), /BLOCKED_CONFLICT/)
  await assert.rejects(store.apply(second), /BLOCKED_CONFLICT/)
  assert.equal(await store.apply(await delivery(events[1])), 'APPLIED')
  const extra = { ...first, leaseToken: randomBytes(32).toString('base64url') }
  await assert.rejects(store.apply(extra), /BLOCKED_CONFLICT/)
})

test('Consumer runner rejects invalid deliveries, waits for commit before ACK and fences stale receipts', async (t) => {
  const { ReaderClient, consumeOnce, flushAcks } = await import('@blobbus/sdk')
  const store = open(database(t))
  t.after(() => store.db.close())
  const first = await delivery(events[0]),
    second = await delivery(events[6]),
    sub = first.subscriptionId
  const requests = []
  let poll = [{ ...first, payloadHash: first.laneId }],
    lose = true,
    stale = false,
    invalidReceipt = false
  const json = (body, status = 200) =>
    new globalThis.Response(JSON.stringify(body), { status })
  const reader = new ReaderClient(
    'http://127.0.0.1',
    formatApiKey(randomUUID(), randomBytes(32)),
    sub,
    1000,
    async (url, opts) => {
      assert.equal(opts.redirect, 'manual')
      const body = JSON.parse(opts.body)
      if (url.endsWith('/poll'))
        return json({
          deliveries: poll,
          serverTime: new Date().toISOString(),
          requestId: 'poll',
        })
      if (url.endsWith('/nack')) {
        requests.push(body.reasonCode)
        return json({ state: 'RETRY', attemptNumber: 1, requestId: 'nack' })
      }
      const item = url.includes(first.deliveryId) ? first : second
      assert(
        store.db
          .prepare('SELECT 1 FROM inbox WHERE local_commit_id=?')
          .get(body.localCommitId),
      )
      requests.push('ack')
      if (lose) {
        lose = false
        throw Error('lost HTTP response')
      }
      if (stale)
        return json(
          { error: { code: 'LEASE_STALE', requestId: 's', retryable: false } },
          409,
        )
      return json({
        deliveryId: item.deliveryId,
        result: 'ACKNOWLEDGED',
        acknowledgedAt: new Date().toISOString(),
        laneCursor: {
          sequence: item.event.sequence,
          laneId: item.laneId,
          eventId: invalidReceipt ? item.laneId : item.eventId,
        },
        requestId: 'ack',
      })
    },
  )
  const tick = () =>
    consumeOnce(store, reader, '518734db-3263-434f-b137-62c9a20c6123', 1)
  assert.equal((await tick()).rejected, 1)
  assert.deepEqual(requests, ['VALIDATION_FAILED'])
  poll = [first]
  assert.equal((await tick()).sent.pending, 1)
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM ack_outbox WHERE state='PENDING'")
      .get().n,
    1,
  )
  // Move only a local retry deadline so the old lease can be reconciled on this tick.
  store.db.exec('UPDATE ack_outbox SET retry_at_ms=0')
  stale = true
  assert.equal((await flushAcks(store, reader, 1)).stale, 1)
  stale = false
  poll = [{ ...first, leaseToken: randomBytes(32).toString('base64url') }]
  assert.equal((await tick()).duplicates, 1)
  poll = [second]
  invalidReceipt = true
  await assert.rejects(tick(), /INVALID_ACK_RECEIPT/)
  assert.equal(store.pending(1)[0].eventId, second.eventId)
  invalidReceipt = false
  assert.equal((await flushAcks(store, reader, 1)).acknowledged, 1)
  assert.equal(store.db.prepare('SELECT count(*) n FROM inbox').get().n, 2)
})

test('A correctly signed invalid job transition rolls back the inbox insert; JobFailed projects on the original executor', async (t) => {
  const store = open(database(t))
  t.after(() => store.db.close())
  await store.apply(await delivery(events[0]))
  async function change(envelope, patch, fields) {
    const e = {
      ...envelope,
      ...patch,
      payload: '0x' + Buffer.from(JSON.stringify(fields)).toString('hex'),
    }
    delete e.expectedEventId
    const result = await verifyEnvelope(e, manifest)
    assert.equal(result.valid, false)
    e.signature = await signFixture(e.producer, result.eventId)
    return delivery(e)
  }
  const started = JSON.parse(Buffer.from(events[6].payload.slice(2), 'hex'))
  await assert.rejects(
    store.apply(
      await change(events[6], {}, { ...started, executorId: 'gpu-unexpected' }),
    ),
    /INVALID_JOB_TRANSITION/,
  )
  assert.equal(store.db.prepare('SELECT count(*) n FROM inbox').get().n, 1)
  assert.equal(store.db.prepare('SELECT count(*) n FROM ack_outbox').get().n, 1)
  await store.apply(await delivery(events[6]))
  const failed = await change(
    events[12],
    { eventType: 4, schemaId: manifest.schemaId(4) },
    {
      executorId: started.executorId,
      jobId: started.jobId,
      errorCode: 'TIMEOUT',
      finishedAtMs: '1700000000099',
    },
  )
  await store.apply(failed)
  assert.equal(store.db.prepare('SELECT state FROM jobs').get().state, 'FAILED')
  assert.equal(
    store.db.prepare('SELECT error_code FROM jobs').get().error_code,
    'TIMEOUT',
  )
  assert.equal(
    store.db.prepare('SELECT last_sequence FROM local_cursors').get()
      .last_sequence,
    '3',
  )
})

test('consumer receipts expose committed job metadata and independently acknowledge delivery', async (t) => {
  const { serveReceipts } = await import('../dist/receipts.js')
  const path = database(t)
  const store = open(path)
  t.after(() => store.db.close())
  const item = await delivery(events[0]), key = randomBytes(32).toString('hex')
  const server = await serveReceipts(path, item.subscriptionId, manifest.appId, key)
  t.after(server.close)
  const url = `http://127.0.0.1:${server.port}/v1/receipts/${item.eventId}`
  const read = async () => (await globalThis.fetch(url, { headers: { authorization: 'Bearer ' + key } })).json()
  const summaryUrl = new URL('summary', url)
  const unknown = '0x' + 'aa'.repeat(32)
  const summary = (ids, bearer = key) => globalThis.fetch(summaryUrl, {
    method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
    body: JSON.stringify({eventIds: ids}),
  })
  assert.equal((await summary([item.eventId], 'wrong')).status, 403)
  assert.equal((await summary(['bad'])).status, 400)
  assert.equal((await globalThis.fetch(url)).status, 403)
  assert.deepEqual(await read(), { state: 'WAITING' })
  await store.apply(item)
  const [intent] = store.pending(1)
  const receipt = await read()
  assert.deepEqual(receipt, { state: 'APPLIED', eventId: item.eventId, commitId: intent.localCommitId,
    committedAt: store.db.prepare('SELECT committed_at FROM inbox').get().committed_at,
    sequence: '1', jobState: 'CREATED', acknowledged: false })
  assert.deepEqual(await (await summary([item.eventId, unknown])).json(), {
    states: {[item.eventId]: 'APPLIED', [unknown]: 'WAITING'},
  })
  store.settle(intent.id, 'ACKNOWLEDGED')
  assert.deepEqual(await (await summary([item.eventId, item.eventId])).json(), { states: {[item.eventId]: 'ACKNOWLEDGED'} })
  assert.deepEqual(await read(), { ...receipt, acknowledged: true })
})
