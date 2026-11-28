import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { URL, fileURLToPath } from 'node:url'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { privateKeyToAccount } from 'viem/accounts'
import { bytesToHex, hexToBytes } from 'viem'
import { hashEvent, hashPayload } from '@blobbus/protocol'
import { loadApplicationManifest, sha256Hex } from '@blobbus/config'
import { migrateStore } from '@blobbus/db/migrations'
import {
  admissionPolicy,
  defaultPolicy,
  provisionContext,
} from '../dist/policy.js'
import { AdmissionStore } from '../dist/admission.js'

const root = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const fixture = JSON.parse(readFileSync(new URL('event.json', root)))
const original = JSON.parse(readFileSync(new URL('application.json', root)))
const schemas = new Map(
  original.schemas.map((ref) => [
    ref.file,
    readFileSync(
      new URL('../../../packages/config/schemas/' + ref.file, import.meta.url),
    ),
  ]),
)
const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0'))
async function setup(t, index, policy = {}) {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    pool = new pg.Pool({ user: 'bb_test_publisher' })
  t.after(() => Promise.all([owner.end(), pool.end()]))
  await migrateStore(owner, 'publisher')
  const raw = Buffer.from(
    JSON.stringify({ ...original, chainId: String(31337 + index) }),
  )
  const manifest = loadApplicationManifest(raw, sha256Hex(raw), schemas)
  const config = admissionPolicy(manifest, { ...defaultPolicy, ...policy })
  const ctx = await provisionContext(owner, manifest, config, '0')
  const store = new AdmissionStore(pool, ctx, manifest, config)
  async function signed(updates = {}) {
    const e = {
      ...fixture,
      chainId: String(manifest.domain.chainId),
      ...updates,
    }
    const fields = {
      ...e,
      producerEpoch: BigInt(e.producerEpoch),
      sequence: BigInt(e.sequence),
      createdAtMs: BigInt(e.createdAtMs),
      payloadHash: hashPayload(hexToBytes(e.payload)),
    }
    const digest = hashEvent(manifest.domain, fields)
    return {
      ...e,
      expectedEventId: digest,
      signature: await signer.sign({ hash: digest }),
    }
  }
  return { pool, ctx, store, signed, owner, raw }
}

test('Concurrent duplicate and retry after lost response keep exactly one receipt, deadline, slot and token debit', async (t) => {
  const { store, ctx, pool, signed, owner } = await setup(t, 20, {
    globalRate: 1,
    producerRate: 1,
  })
  const e = await signed({ serviceClass: 1 })
  const receipts = await Promise.all(
    Array.from({ length: 12 }, () => store.admit(e, e.expectedEventId)),
  )
  assert.equal(receipts.filter((r) => r.result === 'ACCEPTED').length, 1)
  assert.equal(new Set(receipts.map((r) => r.acceptedAt)).size, 1)
  assert.equal(new Set(receipts.map((r) => r.deadlineAt)).size, 1)
  const {
    rows: [before],
  } = await pool.query(
    'SELECT global_count,urgency_tokens FROM publisher.admission_counters WHERE context_id=$1',
    [ctx],
  )
  assert.equal(before.global_count, 1)
  await owner.query(
    'UPDATE publisher.admission_counters SET paused=true WHERE context_id=$1',
    [ctx],
  )
  assert.equal((await store.admit(e)).result, 'DUPLICATE')
  const {
    rows: [after],
  } = await pool.query(
    'SELECT global_count,urgency_tokens FROM publisher.admission_counters WHERE context_id=$1',
    [ctx],
  )
  assert.deepEqual(after, before)
  const wrong = { ...e, signature: '0x' + '00'.repeat(65) }
  await assert.rejects(store.admit(wrong), { code: 'INVALID_SIGNATURE' })
})
test('Authentic invalid version commits conflict evidence and blocks only its lane', async (t) => {
  const { store, ctx, pool, signed } = await setup(t, 21)
  const first = await signed()
  await store.admit(first)
  const bad = await signed({
    payload: bytesToHex(Buffer.from('{"jobId":"wrong"}')),
  })
  for (let i = 0; i < 2; i++)
    await assert.rejects(store.admit(bad), { code: 'SEQUENCE_CONFLICT' })
  const blocked = await store.admit(first)
  assert.equal(blocked.admissionState, 'BLOCKED')
  assert.match(blocked.conflictId, /^[a-f0-9-]{36}$/)
  await assert.rejects(store.admit(bad), {
    details: { kind: 'SAME_POSITION', conflictId: blocked.conflictId },
  })
  const validation = await pool.query(
    'SELECT revision,verification FROM publisher.event_validation WHERE context_id=$1',
    [ctx],
  )
  assert.deepEqual(
    validation.rows,
    Array(2).fill({ revision: '2', verification: 'CONFLICT' }),
  )
  const {
    rows: [r],
  } = await pool.query(
    'SELECT (SELECT count(*) FROM publisher.event_contents WHERE context_id=$1) AS candidates,(SELECT count(*) FROM publisher.conflict_evidence WHERE context_id=$1) AS conflicts,(SELECT count(*) FROM publisher.queue_items WHERE context_id=$1) AS queued',
    [ctx],
  )
  assert.deepEqual(r, { candidates: '2', conflicts: '1', queued: '1' })
})
test('Forensic gap and schema error alone never produce duplicate receipts; late predecessor reveals disagreement', async (t) => {
  const { store, ctx, pool, signed } = await setup(t, 22)
  const gap = await signed({
    sequence: '2',
    previousEventId: '0x' + '77'.repeat(32),
    createdAtMs: '2',
  })
  for (let i = 0; i < 2; i++)
    await assert.rejects(store.admit(gap), { code: 'PREDECESSOR_UNKNOWN' })
  const bad = await signed({
    sequence: '4',
    previousEventId: gap.expectedEventId,
    payload: '0x7b7d',
  })
  for (let i = 0; i < 2; i++)
    await assert.rejects(store.admit(bad), { code: 'SCHEMA_INVALID' })
  const wrongEpoch = await signed({ producerEpoch: '1' })
  await assert.rejects(store.admit(wrongEpoch), {
    code: 'PRODUCER_NOT_ALLOWED',
  })
  await assert.rejects(store.admit(await signed()), {
    code: 'SEQUENCE_CONFLICT',
  })
  assert.equal(
    (
      await pool.query(
        'SELECT global_count FROM publisher.admission_counters WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].global_count,
    0,
  )
  assert.equal(
    (
      await pool.query(
        'SELECT count(*) AS n FROM publisher.event_contents WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].n,
    '3',
  )
})
test('Matching delayed predecessor unlocks replay; byte tokens and slot quotas apply once', async (t) => {
  const { store, signed } = await setup(t, 23, {
    producerCap: 2,
    producerBurst: 100,
    producerRate: 1,
  })
  const first = await signed(),
    next = await signed({
      sequence: '2',
      previousEventId: first.expectedEventId,
    })
  await assert.rejects(store.admit(next), { code: 'PREDECESSOR_UNKNOWN' })
  await store.admit(first)
  assert.equal((await store.admit(next)).result, 'ACCEPTED')
  await assert.rejects(
    store.admit(
      await signed({ sequence: '3', previousEventId: next.expectedEventId }),
    ),
    { code: 'PRODUCER_BACKLOG_FULL' },
  )
  const urgent = await setup(t, 24, { producerBurst: 100, producerRate: 1 })
  await assert.rejects(
    urgent.store.admit(await urgent.signed({ serviceClass: 1 })),
    { code: 'URGENT_QUOTA_EXCEEDED' },
  )
})

test('Real HTTP, durable admission, lost 202, identical redelivery, prefix ordering and immediate revocation', async (t) => {
  const { publisherServer } = await import('../dist/server.js')
  const { ApiKeyAuth } = await import('../dist/auth.js')
  const { PublisherClient } = await import('@blobbus/sdk')
  const { migrateProducer, openProducer, ProducerStore, dispatchNext } =
    await import('../../demo-producer/dist/index.js')
  const { randomUUID, randomBytes, createHash } = await import('node:crypto')
  const { tmpdir } = await import('node:os'),
    { join } = await import('node:path'),
    { mkdtempSync, rmSync } = await import('node:fs')
  const { setTimeout: wait } = await import('node:timers/promises')
  const { store, ctx, pool, owner, raw, signed } = await setup(t, 30)
  await migrateStore(owner, 'control')
  const authPool = new pg.Pool({ user: 'bb_test_intake_auth' })
  const app = publisherServer(store, new ApiKeyAuth(authPool), 100)
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    await app.close()
    await authPool.end()
  })
  const user = randomUUID(),
    key = randomUUID(),
    secret = randomBytes(32)
  await owner.query(
    "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1::uuid,$1::uuid::text,$1::uuid::text,'test','disabled-test-login','{}','owner','ACTIVE')",
    [user],
  )
  await owner.query(
    "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'test','local-demo')",
    [key, createHash('sha256').update(secret).digest(), user],
  )
  const grant = [
    key,
    Buffer.from(fixture.appId.slice(2), 'hex'),
    Buffer.from(fixture.producer.slice(2), 'hex'),
    fixture.producerEpoch,
    fixture.serviceClass,
  ]
  await owner.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'events:publish',$3,$4,$5)",
    grant,
  )
  const bearer = key + '.' + secret.toString('hex')
  const directory = mkdtempSync(join(tmpdir(), 'bb-http-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'db')
  migrateProducer(path)
  const producer = () =>
    new ProducerStore(openProducer(path), store.manifest, {
      pendingSignatureLimit: 64,
      requestedUnitsLimit: 1000000000n,
    })
  let local = producer()
  const command = JSON.parse(readFileSync(new URL('create.json', root)))
  const first = local.append(command)
  const second = local.append({
    ...command,
    commandKey: randomUUID(),
    eventType: 2,
    payload: {
      jobId: command.payload.jobId,
      executorId: command.payload.executorId,
      startedAtMs: '12',
    },
  })
  for (let i = 0; i < 2; i++)
    await local.signPending(command.producer, (hash) => signer.sign({ hash }))
  const seen = []
  let lose = true
  const client = new PublisherClient(
    origin,
    bearer,
    store.manifest,
    10000,
    async (url, init) => {
      const response = await globalThis.fetch(url, init)
      if (init.method === 'POST') {
        seen.push(init.body)
        if (lose) {
          lose = false
          assert.equal(response.status, 202)
          await response.arrayBuffer()
          throw Error('response lost')
        }
      }
      return response
    },
  )
  try {
    assert.deepEqual(await dispatchNext(local, client), {
      eventId: first,
      outcome: 'OUTCOME_UNKNOWN',
    })
    assert.equal(
      local.db
        .prepare("SELECT count(*) AS n FROM outbox WHERE state='READY_TO_SEND'")
        .get().n,
      2,
    )
    local.db.close()
    local = producer()
    await wait(1100)
    assert.deepEqual(await dispatchNext(local, client), {
      eventId: first,
      outcome: 'DUPLICATE',
    })
    assert.deepEqual(await dispatchNext(local, client), {
      eventId: second,
      outcome: 'ACCEPTED',
    })
    assert.equal(seen[0], seen[1])
    assert.equal(seen.length, 3)
    assert.equal(
      (
        await pool.query(
          'SELECT global_count FROM publisher.admission_counters WHERE context_id=$1',
          [ctx],
        )
      ).rows[0].global_count,
      2,
    )
    assert.equal(
      local.db
        .prepare("SELECT count(*) AS n FROM outbox WHERE state='ADMITTED'")
        .get().n,
      2,
    )
    const wire = local.signedEnvelope(second)
    for (const [body, extra, status] of [
      [JSON.stringify(wire), { authorization: 'Bearer invalid' }, 401],
      [JSON.stringify({ ...wire, serviceClass: 3 }), {}, 403],
      ['{"sequence":"2","sequence":"1"}', {}, 400],
      [JSON.stringify(wire), { 'content-encoding': 'gzip' }, 415],
      [JSON.stringify({ ...wire, payload: '0x' + 'ab'.repeat(8193) }), {}, 413],
    ]) {
      const res = await globalThis.fetch(origin + '/v1/events', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + bearer,
          'content-type': 'application/json',
          ...extra,
        },
        body,
      })
      assert.equal(res.status, status)
      const error = await res.json()
      assert.equal(error.error.requestId, res.headers.get('x-request-id'))
      assert(!JSON.stringify(error).includes(bearer))
    }
    const get = (suffix = '') =>
      globalThis.fetch(origin + '/v1/events/' + first + suffix, {
        headers: { authorization: 'Bearer ' + bearer },
      })
    assert.equal((await get()).status, 403)
    await owner.query(
      "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
      grant,
    )
    const checked = await client.getStatus(first)
    assert.equal(checked.eventId, first)
    assert.equal(checked.admissionState, 'QUEUED')
    const meta = await (await get()).json()
    assert.equal(meta.eventId, first)
    assert.equal(meta.verification, 'VALID')
    assert.equal(meta.admissionState, 'QUEUED')
    assert(!('payload' in meta))
    assert(!('signature' in meta))
    assert(!('contentUrl' in meta))
    assert.equal((await get('/content')).status, 403)
    await owner.query(
      "INSERT INTO control.principal_grants VALUES($1,$2,'payload:read',$3,$4,$5)",
      grant,
    )
    assert.equal(
      (await (await get()).json()).contentUrl,
      '/v1/events/' + first + '/content',
    )
    assert.equal(
      (await (await get('/content')).json()).signature,
      local.signedEnvelope(first).signature,
    )
    await t.test(
      'T-REL-002 kill publisher before commit and after commit before reply',
      async (t) => {
        const manifestPath = join(directory, 'application.json')
        writeFileSync(manifestPath, raw)
        const next = await signed({ sequence: '3', previousEventId: second })
        const idBytes = Buffer.from(next.expectedEventId.slice(2), 'hex')
        for (const phase of ['before', 'after']) {
          const child = fork(
            new URL('./crash-worker.mjs', import.meta.url),
            [],
            { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
          )
          t.after(() => {
            if (child.exitCode === null && child.signalCode === null)
              child.kill('SIGKILL')
          })
          const exit = once(child, 'exit')
          const ready = once(child, 'message', {
            signal: globalThis.AbortSignal.timeout(10000),
          })
          child.send({
            phase,
            contextId: ctx,
            path: manifestPath,
            pin: store.manifest.digest,
            schemas: fileURLToPath(
              new URL('../../../packages/config/schemas/', import.meta.url),
            ),
          })
          const [url] = await ready
          await assert.rejects(
            new PublisherClient(url, bearer, store.manifest).submit(next),
            { code: 'OUTCOME_UNKNOWN', retryable: true },
          )
          assert.deepEqual(await exit, [null, 'SIGKILL'])
          const {
            rows: [state],
          } = await pool.query(
            `SELECT
           EXISTS(SELECT FROM publisher.event_contents WHERE context_id=$1 AND event_id=$2) AS content,
           EXISTS(SELECT FROM publisher.queue_items WHERE context_id=$1 AND event_id=$2) AS receipt,
           global_count FROM publisher.admission_counters WHERE context_id=$1`,
            [ctx, idBytes],
          )
          assert.deepEqual(state, {
            content: phase === 'after',
            receipt: phase === 'after',
            global_count: phase === 'after' ? 3 : 2,
          })
        }
        const replay = await client.submit(next)
        assert.equal(replay.result, 'DUPLICATE')
        assert.equal(replay.eventId, next.expectedEventId)
      },
    )
    await owner.query(
      'UPDATE control.api_keys SET revoked_at=clock_timestamp() WHERE key_id=$1',
      [key],
    )
    await assert.rejects(client.submit(wire), {
      code: 'INVALID_API_KEY',
      retryable: false,
    })
  } finally {
    local.db.close()
  }
})
