import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { hexToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { loadApplicationManifest, sha256Hex } from '@blobbus/config'
import { migrateStore } from '@blobbus/db/migrations'
import { encodedBatchSize, hashEvent, hashPayload } from '@blobbus/protocol'
import { admissionPolicy, defaultPolicy, provisionContext } from '../dist/policy.js'
import { AdmissionStore } from '../dist/admission.js'

const exec = promisify(execFile)
const hex32 = n => '0x' + n.toString(16).padStart(64, '0')
const original = JSON.parse(readFileSync(new URL('../../../fixtures/gpu-v1/application.json', import.meta.url)))
const template = JSON.parse(readFileSync(new URL('../../../fixtures/gpu-v1/event.json', import.meta.url)))
const schemas = new Map(original.schemas.map(({ file }) => [file,
  readFileSync(new URL('../../../packages/config/schemas/' + file, import.meta.url))]))

test('durable urgent byte buckets limit distinct floods, preserve duplicate tokens and refill across a new process', async t => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' })
  const runtime = new pg.Pool({ user: 'bb_test_publisher' })
  t.after(() => Promise.all([owner.end(), runtime.end()]))
  await migrateStore(owner, 'publisher')
  const keys = [1, 2, 3].map(n => privateKeyToAccount(hex32(n)))
  const size = encodedBatchSize([hexToBytes(template.payload).length]) - 224
  const policy = { ...defaultPolicy, globalBurst: 3 * size, producerBurst: 2 * size,
    globalRate: 1, producerRate: 1 }
  const document = { ...original, chainId: '31946', allowedProducerEpochs: keys.flatMap((key, p) =>
    Array.from({ length: 24 }, (_, lane) => ({ producer: key.address.toLowerCase(), producerEpoch: '0',
      streamId: hex32(100 * p + lane + 1), serviceClasses: p === 2 ? [2] : [1, 2] }))) }
  const raw = Buffer.from(JSON.stringify(document))
  const manifest = loadApplicationManifest(raw, sha256Hex(raw), schemas)
  const config = admissionPolicy(manifest, policy)
  const contextId = await provisionContext(owner, manifest, config, '0')
  const store = new AdmissionStore(runtime, contextId, manifest, config)
  async function signed(p, lane, serviceClass = 1) {
    const event = { ...template, chainId: document.chainId, producer: keys[p].address.toLowerCase(),
      streamId: hex32(100 * p + lane + 1), serviceClass }
    const digest = hashEvent(manifest.domain, { ...event, producerEpoch: BigInt(event.producerEpoch),
      sequence: BigInt(event.sequence), createdAtMs: BigInt(event.createdAtMs),
      payloadHash: hashPayload(hexToBytes(event.payload)) })
    return { ...event, expectedEventId: digest, signature: await keys[p].sign({ hash: digest }) }
  }
  async function snapshot() {
    const { rows: [global] } = await runtime.query(
      'SELECT global_count,urgency_tokens,refill_at FROM publisher.admission_counters WHERE context_id=$1', [contextId])
    const { rows: producers } = await runtime.query(
      `SELECT '0x'||encode(producer,'hex') AS producer,queued_count,urgency_tokens,refill_at
       FROM publisher.producer_counters WHERE context_id=$1 ORDER BY producer`, [contextId])
    return { global, producers }
  }
  async function restarted(events) {
    const path = join(process.env.BB_TEST_PG_RUN_DIR, 'urgent-quota-restart.json')
    writeFileSync(path, JSON.stringify({ manifest: document, policy, contextId, events }), { mode: 0o600 })
    const { stdout } = await exec(process.execPath,
      [fileURLToPath(new URL('./urgent-quota-restart.mjs', import.meta.url)), path], { timeout: 30000 })
    return JSON.parse(stdout)
  }

  const first = await signed(0, 0)
  const duplicates = await Promise.all(Array.from({ length: 16 }, () => store.admit(first, first.expectedEventId)))
  assert.equal(duplicates.filter(r => r.result === 'ACCEPTED').length, 1)
  assert.equal(duplicates.filter(r => r.result === 'DUPLICATE').length, 15)
  assert.equal(new Set(duplicates.map(r => r.acceptedAt)).size, 1)
  assert.equal(new Set(duplicates.map(r => r.deadlineAt)).size, 1)
  const one = await snapshot()
  assert.equal(Number(one.global.urgency_tokens), 2 * size)
  assert.equal(Number(one.producers[0].urgency_tokens), size)
  // A future high-water timestamp models a backwards wall-clock movement. It
  // must not refill either bucket, even if flood processing is slow.
  await owner.query(`UPDATE publisher.admission_counters SET refill_at=clock_timestamp()+interval '1 hour' WHERE context_id=$1`, [contextId])
  await owner.query(`UPDATE publisher.producer_counters SET refill_at=clock_timestamp()+interval '1 hour' WHERE context_id=$1`, [contextId])

  const a = await Promise.all(Array.from({ length: 12 }, (_, i) => signed(0, i + 1)))
  const aResults = await Promise.allSettled(a.map(event => store.admit(event)))
  assert.equal(aResults.filter(r => r.status === 'fulfilled').length, 1,
    'producer A cannot borrow the remaining global allowance for a third urgent event')
  for (const r of aResults.filter(r => r.status === 'rejected')) assert.equal(r.reason.code, 'URGENT_QUOTA_EXCEEDED')
  const b = await Promise.all(Array.from({ length: 12 }, (_, i) => signed(1, i)))
  const bResults = await Promise.allSettled(b.map(event => store.admit(event)))
  assert.equal(bResults.filter(r => r.status === 'fulfilled').length, 1,
    'producer B has two-event credit but only one event fits the shared global bucket')
  for (const r of bResults.filter(r => r.status === 'rejected')) assert.equal(r.reason.code, 'URGENT_QUOTA_EXCEEDED')
  const exhausted = await snapshot()
  assert.equal(exhausted.global.global_count, 3)
  assert.equal(Number(exhausted.global.urgency_tokens), 0)
  assert.equal(exhausted.producers.find(p => p.producer === keys[0].address.toLowerCase()).queued_count, 2)
  assert.equal(Number(exhausted.producers.find(p => p.producer === keys[0].address.toLowerCase()).urgency_tokens), 0)
  assert.equal(Number(exhausted.producers.find(p => p.producer === keys[1].address.toLowerCase()).urgency_tokens), size)

  const retry = a[aResults.findIndex(r => r.status === 'rejected')]
  assert.deepEqual(await restarted([retry]), [{ code: 'URGENT_QUOTA_EXCEEDED' }])
  assert.deepEqual(await snapshot(), exhausted, 'process recreation must not reset durable bucket state')
  assert.equal((await store.admit(await signed(0, 23, 2))).result, 'ACCEPTED',
    'normal service is admitted despite depleted urgency tokens')
  const normal = await snapshot()
  assert.equal(normal.global.global_count, 4)
  assert.equal(Number(normal.global.urgency_tokens), 0)
  assert.equal(Number(normal.producers.find(p => p.producer === keys[0].address.toLowerCase()).urgency_tokens), 0)
  await assert.rejects(store.admit(await signed(2, 0)), { code: 'PRODUCER_NOT_ALLOWED' })
  assert.deepEqual(await snapshot(), normal, 'a producer without urgent entitlement cannot debit a bucket')

  // A real persisted partial refill remains too small after a process restart.
  // The interval is hundreds of seconds, avoiding a timing-sensitive boundary.
  for (const table of ['admission_counters', 'producer_counters'])
    await owner.query(`UPDATE publisher.${table} SET refill_at=clock_timestamp()-$2::int*interval '1 second' WHERE context_id=$1`,
      [contextId, Math.floor(size / 2)])
  const partial = await snapshot()
  assert.deepEqual(await restarted([retry]), [{ code: 'URGENT_QUOTA_EXCEEDED' }])
  assert.deepEqual(await snapshot(), partial, 'a refused event cannot consume or rewrite refill state')

  // A large forward elapsed interval earns no more than one configured burst.
  for (const table of ['admission_counters', 'producer_counters'])
    await owner.query(`UPDATE publisher.${table} SET refill_at=clock_timestamp()-interval '1 day' WHERE context_id=$1`, [contextId])
  assert.deepEqual(await restarted([retry]), [{ result: 'ACCEPTED' }])
  const refilled = await snapshot()
  assert.equal(refilled.global.global_count, 5)
  assert.equal(Number(refilled.global.urgency_tokens), 2 * size)
  assert.equal(Number(refilled.producers.find(p => p.producer === keys[0].address.toLowerCase()).urgency_tokens), size)
  assert.deepEqual(await restarted(Array.from({ length: 12 }, () => retry)),
    Array.from({ length: 12 }, () => ({ result: 'DUPLICATE' })))
  assert.deepEqual(await snapshot(), refilled, 'duplicate flood after restart neither refills nor debits tokens')
})
