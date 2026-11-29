import { qualifyIntakeRestart } from './restart-intake.mjs'
import { performance } from 'node:perf_hooks'
import { createRequire } from 'node:module'
import { notificationFrames } from '@blobbus/config/notification'
import { formatApiKey } from '@blobbus/config/api-key'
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

async function grantTestPublisher(owner) {
  const { randomUUID, randomBytes, createHash } = await import('node:crypto')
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
  const bearer = formatApiKey(key, secret)
  return { key, grant, bearer }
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

test('T-REL-016: unavailable publisher database yields retryable 503, then the same event is admitted once', async (t) => {
  const { publisherServer } = await import('../dist/server.js')
  const { ApiKeyAuth } = await import('../dist/auth.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { store, owner, ctx, signed } = await setup(t, 96)
  await migrateStore(owner, 'control')
  const { bearer } = await grantTestPublisher(owner)
  const socketDir = mkdtempSync(join(tmpdir(), 'bb-absent-pg-'))
  const unavailable = new pg.Pool({ user: 'bb_test_publisher', host: socketDir })
  const auth = new pg.Pool({ user: 'bb_test_intake_auth' })
  const offline = publisherServer(
    new AdmissionStore(unavailable, ctx, store.manifest, store.config),
    new ApiKeyAuth(auth),
    100,
  )
  const restored = publisherServer(store, new ApiKeyAuth(auth), 100)
  t.after(async () => {
    await Promise.all([offline.close(), restored.close()])
    await Promise.all([unavailable.end(), auth.end()])
    rmSync(socketDir, { recursive: true, force: true })
  })
  const e = await signed()
  const request = {
    method: 'POST',
    url: '/v1/events',
    payload: JSON.stringify(e),
    headers: {
      authorization: 'Bearer ' + bearer,
      'content-type': 'application/json',
      'idempotency-key': e.expectedEventId,
    },
  }
  const failed = await offline.inject(request)
  assert.equal(failed.statusCode, 503)
  assert.deepEqual(failed.json().error, {
    code: 'DEPENDENCY_UNAVAILABLE',
    message: 'DEPENDENCY_UNAVAILABLE',
    retryable: true,
    requestId: failed.headers['x-request-id'],
    details: {},
  })
  const counts = async () =>
    (
      await owner.query(
        `SELECT global_count, (SELECT count(*)::int FROM publisher.queue_items WHERE context_id=$1) receipts
         FROM publisher.admission_counters WHERE context_id=$1`,
        [ctx],
      )
    ).rows[0]
  assert.deepEqual(await counts(), { global_count: 0, receipts: 0 })
  const accepted = await restored.inject(request)
  assert.equal(accepted.statusCode, 202)
  assert.equal(accepted.json().eventId, e.expectedEventId)
  const duplicate = await restored.inject(request)
  assert.equal(duplicate.statusCode, 200)
  assert.equal(duplicate.json().result, 'DUPLICATE')
  assert.equal(duplicate.json().acceptedAt, accepted.json().acceptedAt)
  assert.equal(duplicate.json().deadlineAt, accepted.json().deadlineAt)
  assert.deepEqual(await counts(), { global_count: 1, receipts: 1 })
})

test('Real HTTP, durable admission, lost 202, identical redelivery, prefix ordering and immediate revocation', async (t) => {
  const { publisherServer } = await import('../dist/server.js')
  const { ApiKeyAuth } = await import('../dist/auth.js')
  const { PublisherClient } = await import('@blobbus/sdk')
  const {
    migrateProducer,
    openProducer,
    ProducerStore,
    ProducerCheckpoints,
    dispatchNext,
  } = await import('../../demo-producer/dist/index.js')
  const { randomUUID } = await import('node:crypto')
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
  const { key, grant, bearer } = await grantTestPublisher(owner)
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
    const snapshots = new ProducerCheckpoints(local)
    const commandKey = randomUUID()
    const checkpointId = snapshots.prepare({
      commandKey,
      producer: command.producer,
      producerEpoch: command.producerEpoch,
      streamId: command.streamId,
    })
    const cp = await snapshots.sign(commandKey, command.producer, (hash) =>
      signer.sign({ hash }),
    )
    const headers = { authorization: 'Bearer ' + bearer }
    const post = async (payload, extra = {}) =>
      app.inject({
        method: 'POST',
        url: '/v1/checkpoints',
        headers: { ...headers, ...extra },
        payload,
      })
    assert.equal((await post(cp)).statusCode, 403)
    await owner.query(
      'INSERT INTO control.checkpoint_grants VALUES($1,$2,$3,$4,$5)',
      [...grant.slice(0, 4), Buffer.from(command.streamId.slice(2), 'hex')],
    )
    for (const [bad, extra, status] of [
      [{ ...cp, serviceClass: 2 }, {}, 400],
      [{ ...cp, streamId: '0x' + '66'.repeat(32) }, {}, 403],
      [{ ...cp, expectedCheckpointId: first }, {}, 409],
      [{ ...cp, lastSequence: '0' }, {}, 400],
      [{ ...cp, signature: local.signedEnvelope(second).signature }, {}, 422],
      [cp, { 'idempotency-key': second }, 409],
    ])
      assert.equal((await post(bad, extra)).statusCode, status)
    const get = (suffix = '') =>
      globalThis.fetch(origin + '/v1/events/' + first + suffix, {
        headers: { authorization: 'Bearer ' + bearer },
      })
    assert.equal((await get()).status, 403)
    await owner.query(
      "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
      grant,
    )
    const streamAbort = new globalThis.AbortController()
    t.after(() => streamAbort.abort())
    const response = await globalThis.fetch(
      origin + '/v1/notifications?appId=' + fixture.appId,
      {
        headers: { ...headers, accept: 'text/event-stream' },
        signal: globalThis.AbortSignal.any([
          streamAbort.signal,
          globalThis.AbortSignal.timeout(10000),
        ]),
      },
    )
    assert.equal(response.status, 200)
    const hints = notificationFrames(response.body)
    assert.equal((await hints.next()).value, null)
    const receipts = await Promise.all([post(cp), post(cp)])
    assert.deepEqual(receipts.map((r) => r.statusCode).sort(), [200, 202])
    const cpReceipt = await snapshots.submit(
      commandKey,
      new PublisherClient(origin, bearer, store.manifest),
    )
    assert.equal(cpReceipt.result, 'DUPLICATE')
    assert.equal(cpReceipt.checkpointId, checkpointId)
    assert(
      receipts.every(
        (r) => r.json().relayOperationId === cpReceipt.relayOperationId,
      ),
    )
    const checkpointHint = (await hints.next()).value
    assert.equal(checkpointHint.kind, 'checkpoint_changed')
    assert.equal(checkpointHint.data.checkpointId, checkpointId)
    const operationHint = (await hints.next()).value
    assert.equal(operationHint.kind, 'operation_changed')
    assert.equal(operationHint.data.operationId, cpReceipt.relayOperationId)
    await pool.query(
      'UPDATE publisher.queue_items SET revision=revision+1 WHERE context_id=$1 AND event_id=$2',
      [ctx, Buffer.from(first.slice(2), 'hex')],
    )
    const eventHint = (await hints.next()).value
    assert.equal(eventHint.kind, 'event_changed')
    assert.equal(eventHint.data.eventId, first)
    streamAbort.abort()
    const relay = await app.inject({ url: cpReceipt.statusUrl, headers })
    assert.equal(relay.json().relayState, 'QUEUED')
    assert(!relay.body.includes(cp.signature))
    assert.equal(cp.lastEventId, second)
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
        let restartStart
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
          if (phase === 'after') restartStart = performance.now()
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
        await qualifyIntakeRestart({start:restartStart,directory,manifestPath,store,ctx,bearer,next})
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

test('Dispatch reservation, lease takeover, lost send, nonfinal revert, reorg and finalized costs', async (t) => {
  const { DispatchStore } = await import('../dist/dispatch-store.js')
  const {
    discoverQueue,
    discoverFifoPlan,
    discoverWeightedPlan,
    loadQueuePlan,
  } = await import('../dist/queue-plan.js')
  const { replayFifo } = await import('@blobbus/scheduler')
  const { claimSender, provisionSender } = await import(
    '../dist/sender-account.js'
  )
  const { broadcast } = await import('../dist/broadcast.js')
  const { cancelPrepared, reconcileFamily } = await import(
    '../dist/reconciliation.js'
  )
  const { randomUUID } = await import('node:crypto')
  const { priceTransports } = await import('@blobbus/chain')
  const { keccak256, parseTransaction } = await import('viem')
  const { prepareReplacement } = await import('../dist/replacement.js')
  const { store, pool, ctx, signed, owner } = await setup(t, 50)
  const first = await signed(),
    second = await signed({
      sequence: '2',
      previousEventId: first.expectedEventId,
      createdAtMs: '2',
    })
  await store.admit(first)
  await store.admit(second)
  const payer = privateKeyToAccount('0x' + '2'.padStart(64, '0'))
  const addr = payer.address.toLowerCase()
  const account = await provisionSender(owner, ctx, addr, '0', '10000000')
  const contenders = await Promise.all(
    Array.from({ length: 8 }, () => claimSender(pool, account, randomUUID())),
  )
  assert.equal(contenders.filter(Boolean).length, 1)
  let lease = contenders.find(Boolean)
  const sender = new DispatchStore(
    pool,
    ctx,
    store.manifest,
    store.config.digest,
  )
  const witness = await discoverFifoPlan(pool, ctx, new Date())
  const ids = witness.plan.eventIds
  const persisted = JSON.parse(
    JSON.stringify(witness, (_key, v) =>
      typeof v === 'bigint' ? String(v) : v,
    ),
  )
  assert.deepEqual(replayFifo(persisted), witness.plan)
  assert.deepEqual(ids, [first.expectedEventId, second.expectedEventId])
  const quote = {
    executionPrice: 2n,
    maxFeePerGas: 3n,
    blobBaseFee: 1n,
    maxFeePerBlobGas: 2n,
    networkGasCap: 500000n,
    blobGasPerBlob: 131072n,
  }
  async function inputs(ids, blob = false) {
    const plan = await loadQueuePlan(pool, ctx, store.manifest, ids)
    const calldata = {
        gasEstimate: blob ? 200000n : 23000n,
        gasLimit: blob ? 220000n : 26000n,
      },
      reg = { gasEstimate: 21000n, gasLimit: 24000n }
    const funds = await sender.funds(account),
      balance = 100000000000n
    return {
      operationId: randomUUID(),
      tip: 1n,
      plan,
      nonces: { pending: 0n, latest: 0n },
      estimate: {
        head: { number: 1n, hash: '0x' + 'aa'.repeat(32) },
        batchHash: plan.batch.hash,
        calldata,
        blob: reg,
        quote,
        balance,
        prices: priceTransports(quote, { ...funds, balance }, calldata, reg),
      },
    }
  }
  // Selecting the child alone cannot advance a lane across an unpublished predecessor.
  await assert.rejects(
    sender.prepare(lease, await inputs([ids[1]])),
    /PREFIX_BLOCKED/,
  )
  const kzg = createRequire(import.meta.resolve('@blobbus/chain'))('c-kzg')
  const failedProof = t.mock.method(kzg, 'verifyBlobKzgProof', () => false)
  const unsigned = await sender.prepare(lease, await inputs([ids[0]], true))
  assert.equal(failedProof.mock.callCount(), 0)
  const unexpectedSign = () => assert.fail('signer called before KZG verification')
  await assert.rejects(sender.sign(lease, unsigned, unexpectedSign), /INVALID_LOCAL_KZG_PROOF/)
  assert.equal(failedProof.mock.callCount(), 1)
  failedProof.mock.restore()
  const unsignedState = await pool.query(
    `SELECT f.resolution,t.state,t.tx_hash,t.network_bytes,a.next_nonce FROM publisher.nonce_families f
     JOIN publisher.tx_attempts t ON t.family_id=f.id
     JOIN publisher.signer_accounts a ON a.id=f.signer_account_id WHERE f.id=$1`,
    [unsigned],
  )
  assert.deepEqual(unsignedState.rows[0], {
    resolution: 'CANCELLED', state: 'CANCELLED', tx_hash: null, network_bytes: null, next_nonce: '0',
  })
  assert.deepEqual(await discoverQueue(pool, ctx, new Date()), ids)
  assert.equal((await sender.funds(account)).activeUpperReservations, 0n)
  const input = await inputs([ids[0]], true)
  const same = await Promise.all([
    sender.prepare(lease, input),
    sender.prepare(lease, input),
  ])
  assert.deepEqual(same, [input.operationId, input.operationId])
  await assert.rejects(
    sender.prepare(lease, { ...input, operationId: randomUUID() }),
    /SENDER_BUSY/,
  )
  const family = same[0],
    attempt = (
      await pool.query(
        'SELECT id FROM publisher.tx_attempts WHERE family_id=$1',
        [family],
      )
    ).rows[0].id
  const { RecordVerificationPool } = await import('@blobbus/protocol/node-verifier')
  const unavailable = new RecordVerificationPool(1)
  await unavailable.close()
  await assert.rejects(
    sender.sign(lease, family, unexpectedSign, unavailable),
    /SIGNATURE_POOL_CLOSED/,
  )
  assert.equal((await pool.query(
    'SELECT state FROM publisher.tx_attempts WHERE id=$1', [attempt],
  )).rows[0].state, 'PREPARED')
  const upper = input.estimate.prices.selected.upperWei
  assert.equal((await sender.funds(account)).activeUpperReservations, upper)
  assert.deepEqual(await discoverQueue(pool, ctx, new Date()), [])
  await assert.rejects(
    sender.sign(lease, family, async (digest) => {
      await owner.query(
        "UPDATE publisher.signer_accounts SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
        [account],
      )
      lease = await claimSender(pool, account, randomUUID())
      return payer.sign({ hash: digest })
    }),
    /LEASE_LOST/,
  )
  assert.equal(
    (
      await pool.query('SELECT state FROM publisher.tx_attempts WHERE id=$1', [
        attempt,
      ])
    ).rows[0].state,
    'PREPARED',
  )
  const hash = await sender.sign(lease, family, (d) => payer.sign({ hash: d }))
  await assert.rejects(
    cancelPrepared(pool, ctx, lease, family),
    /CANCELLATION_UNSAFE/,
  )
  let networkBytes
  assert.equal(
    await broadcast(pool, ctx, lease, attempt, 'test-el', async (wire) => {
      const row = (
        await pool.query('SELECT * FROM publisher.tx_attempts WHERE id=$1', [
          attempt,
        ])
      ).rows[0]
      assert.equal(row.state, 'SUBMITTING')
      assert.equal('0x' + row.network_bytes.toString('hex'), wire)
      assert.equal(keccak256(row.raw_transaction), hash)
      assert(!row.raw_transaction.equals(row.network_bytes))
      networkBytes = wire
      throw Error('lost response')
    }),
    'UNKNOWN',
  )
  const blockHash = '0x' + '12'.repeat(32),
    branch = '0x' + '34'.repeat(32)
  let receipt = null,
    pending = false,
    finalized = false,
    canonical = blockHash,
    nonce = '0x0'
  async function rpc(method, params) {
    if (method === 'eth_chainId')
      return '0x' + store.manifest.domain.chainId.toString(16)
    if (method === 'eth_getTransactionCount') return nonce
    if (method === 'eth_getTransactionReceipt')
      return params[0] === hash ? receipt : null
    if (method === 'eth_getTransactionByHash')
      return pending && params[0] === hash
        ? {
            nonce: '0x0',
            from: addr,
            to: store.manifest.domain.verifyingContract,
            hash,
            blockHash: null,
          }
        : null
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'finalized' && !finalized)
        return { number: '0x0', hash: branch }
      return {
        number: '0x9',
        hash: canonical,
        transactions: receipt ? [hash] : [],
      }
    }
    throw Error('unexpected method')
  }
  const reconcile = () => reconcileFamily(pool, ctx, lease, family, rpc)
  const absent = await reconcile()
  assert.equal(absent.canSend, true)
  assert.equal(
    await broadcast(
      pool,
      ctx,
      lease,
      attempt,
      'test-el',
      async (wire) => {
        assert.equal(wire, networkBytes)
        return hash
      },
      'UNKNOWN',
      absent.revision,
    ),
    'SUBMITTED',
  )
  pending = true
  assert.equal((await reconcile()).state, 'SUBMITTED')
  const beforeReplace = await reconcile()
  const caps = {
    maxFeePerGas: 7n,
    maxPriorityFeePerGas: 2n,
    maxFeePerBlobGas: 4n,
  }
  const base = { id: attempt, revision: beforeReplace.revision }
  await assert.rejects(
    prepareReplacement(pool, ctx, lease, family, base, caps, 10000000n, 10n),
    /BUDGET_EXHAUSTED/,
  )
  const replacement = await prepareReplacement(
    pool,
    ctx,
    lease,
    family,
    base,
    caps,
    10000000n,
    10000000n,
  )
  await assert.rejects(
    prepareReplacement(
      pool,
      ctx,
      lease,
      family,
      base,
      caps,
      10000000n,
      10000000n,
    ),
    /REPLACEMENT_STALE/,
  )
  const replacedUpper = 24000n * 7n + 131072n * 4n
  assert.equal(
    (await sender.funds(account)).activeUpperReservations,
    replacedUpper,
  )
  const failedReplacementProof = t.mock.method(kzg, 'verifyBlobKzgProof', () => false)
  await assert.rejects(sender.sign(lease, family, unexpectedSign), /INVALID_LOCAL_KZG_PROOF/)
  failedReplacementProof.mock.restore()
  assert.equal((await sender.funds(account)).activeUpperReservations, replacedUpper)
  assert.equal((await pool.query(
    'SELECT resolution FROM publisher.nonce_families WHERE id=$1', [family],
  )).rows[0].resolution, 'OPEN')
  const replacementHash = await sender.sign(lease, family, (d) =>
    payer.sign({ hash: d }),
  )
  assert.notEqual(replacementHash, hash)
  const approved = await reconcile()
  assert.equal(approved.canSend, true)
  await broadcast(pool, ctx, lease, replacement, 'test-el', async (wire) => {
    const old = parseTransaction(networkBytes),
      changed = parseTransaction(wire)
    for (const k of [
      'type',
      'gas',
      'chainId',
      'nonce',
      'to',
      'value',
      'data',
      'accessList',
      'sidecars',
      'blobVersionedHashes',
    ])
      assert.deepEqual(changed[k], old[k])
    assert.equal(changed.maxFeePerGas, 7n)
    assert.equal(changed.maxFeePerBlobGas, 4n)
    return replacementHash
  })
  const received = {
    transactionHash: hash,
    blockHash,
    blockNumber: '0x9',
    from: addr,
    to: store.manifest.domain.verifyingContract,
    status: '0x0',
    gasUsed: '0x5208',
    effectiveGasPrice: '0x2',
    blobGasUsed: '0x20000',
    blobGasPrice: '0x1',
  }
  pending = false
  nonce = '0x1'
  receipt = received
  assert.equal((await reconcile()).state, 'MINED_REVERT')
  assert.equal(
    (await sender.funds(account)).activeUpperReservations,
    replacedUpper,
  )
  assert.deepEqual(await discoverQueue(pool, ctx, new Date()), [])
  // A different lane could use nonce 1 at this point. The successor is still blocked.
  nonce = '0x0'
  receipt = null
  canonical = branch
  assert.equal((await reconcile()).state, 'UNKNOWN')
  let history = await pool.query(
    'SELECT canonical,finalized FROM publisher.receipt_observations WHERE attempt_id=$1',
    [attempt],
  )
  assert.deepEqual(history.rows, [{ canonical: false, finalized: false }])
  receipt = { ...received, status: '0x1', blockHash: branch }
  nonce = '0x1'
  assert.equal((await reconcile()).state, 'MINED_SUCCESS')
  assert.deepEqual(await discoverQueue(pool, ctx, new Date()), [ids[1]])
  const fairCredit = async () =>
    Number(
      (
        await pool.query(
          'SELECT deficit_bytes FROM publisher.producer_scheduler_state WHERE context_id=$1',
          [ctx],
        )
      ).rows[0]?.deficit_bytes ?? 0,
    )
  const next = await inputs([ids[1]])
  next.fair = await discoverWeightedPlan(pool, ctx, new Date(), {})
  assert.deepEqual(
    next.fair.result.service.map((s) => s.source),
    ['DRR'],
  )
  const service = next.fair.result.service[0].bytes

  next.nonces = { pending: 1n, latest: 1n }
  const nextFamily = await sender.prepare(lease, next)
  assert.equal(await fairCredit(), 1024 - service)
  const persistedFair = (
    await pool.query(
      'SELECT decision FROM publisher.batches b JOIN publisher.nonce_families f ON f.batch_id=b.id WHERE f.id=$1',
      [nextFamily],
    )
  ).rows[0].decision
  assert.equal(persistedFair.algorithm, 'EDF_DRR')
  assert.equal(persistedFair.selection.result.service[0].eventId, ids[1])
  await cancelPrepared(pool, ctx, lease, nextFamily)
  assert.equal(await fairCredit(), 1024)
  await assert.rejects(
    sender.prepare(lease, {
      ...(await inputs([ids[1]])),
      nonces: next.nonces,
      fair: next.fair,
    }),
    /STALE_SCHEDULER_STATE/,
  )
  assert.equal(
    (await sender.funds(account)).activeUpperReservations,
    replacedUpper,
  )
  finalized = true
  assert.equal((await reconcile()).state, 'FINAL_SUCCESS')
  assert.equal((await reconcile()).state, 'FINAL_SUCCESS')
  assert.deepEqual(await sender.funds(account), {
    totalBudget: 10000000n,
    activeUpperReservations: 0n,
    finalizedDebits: 173072n,
  })
  history = await pool.query(
    'SELECT kind FROM publisher.budget_ledger WHERE family_id=$1 ORDER BY kind',
    [family],
  )
  assert.deepEqual(
    history.rows.map((r) => r.kind),
    ['ACTUAL', 'RELEASE', 'RESERVE', 'RESERVE'],
  )
  assert.equal((await store.admit(first)).admissionState, 'SETTLED')
  assert.deepEqual(await discoverQueue(pool, ctx, new Date()), [ids[1]])
  // A finalized status-zero receipt charges gas, retains the admission slot and releases its selection.
  const retryPlan = await inputs([ids[1]])
  retryPlan.fair = await discoverWeightedPlan(pool, ctx, new Date(), {})
  retryPlan.nonces = { latest: 1n, pending: 1n }
  const revertedFamily = await sender.prepare(lease, retryPlan)
  assert.equal(await fairCredit(), 1024 - service)
  assert.equal(await sender.prepare(lease, retryPlan), revertedFamily)
  assert.equal(await fairCredit(), 1024 - service)
  const revertedHash = await sender.sign(lease, revertedFamily, (d) =>
    payer.sign({ hash: d }),
  )
  const revertedAttempt = (
    await pool.query(
      'SELECT id FROM publisher.tx_attempts WHERE family_id=$1',
      [revertedFamily],
    )
  ).rows[0].id
  await broadcast(
    pool,
    ctx,
    lease,
    revertedAttempt,
    'test-el',
    async () => revertedHash,
  )
  const revertedReceipt = {
    ...received,
    status: '0x0',
    transactionHash: revertedHash,
    blockHash: branch,
    blobGasUsed: undefined,
    blobGasPrice: undefined,
  }
  const revertRpc = async (method, params) => {
    if (method === 'eth_getTransactionReceipt') return revertedReceipt
    if (method === 'eth_getTransactionCount') return '0x2'
    if (method === 'eth_getBlockByNumber')
      return { number: '0x9', hash: branch, transactions: [revertedHash] }
    return rpc(method, params)
  }
  assert.equal(
    (await reconcileFamily(pool, ctx, lease, revertedFamily, revertRpc)).state,
    'FINAL_REVERT',
  )
  assert.equal((await store.admit(second)).admissionState, 'QUEUED')
  assert.equal(await fairCredit(), 1024)
  assert.equal((await sender.funds(account)).finalizedDebits, 173072n + 42000n)
  assert.equal((await sender.funds(account)).activeUpperReservations, 0n)
  const badNonce = await inputs([ids[1]])
  badNonce.nonces = { pending: 3n, latest: 3n }
  await assert.rejects(
    sender.prepare(lease, badNonce),
    /UNEXPECTED_NONCE_CONSUMED/,
  )
  assert.equal(
    (
      await pool.query(
        'SELECT paused_reason FROM publisher.signer_accounts WHERE id=$1',
        [account],
      )
    ).rows[0].paused_reason,
    'UNEXPECTED_NONCE_CONSUMED',
  )
})

test('A bounded DRR tick commits only earned progress and competing retries cannot credit the round twice', async (t) => {
  const { randomUUID } = await import('node:crypto')
  const { claimSender, provisionSender } = await import(
    '../dist/sender-account.js'
  )
  const { DispatchStore } = await import('../dist/dispatch-store.js')
  const { discoverWeightedPlan } = await import('../dist/queue-plan.js')
  const { pool, owner, ctx, store, signed } = await setup(t, 54, {
    scheduler: { algorithm: 'EDF_DRR', weights: {} },
  })
  const e = await signed({ payload: fixture.payload + '20'.repeat(1200) })
  await store.admit(e)
  const account = await provisionSender(
    owner,
    ctx,
    '0x' + '33'.repeat(20),
    '0',
    '10000000',
  )
  const lease = await claimSender(pool, account, randomUUID())
  const sender = new DispatchStore(
    pool,
    ctx,
    store.manifest,
    store.config.digest,
  )
  const preview = () => discoverWeightedPlan(pool, ctx, new Date(), {}, 1)
  const one = await preview()
  assert.equal(one.result.service.length, 0)
  assert(one.result.visitLimitReached)
  const competing = await Promise.allSettled([
    sender.recordFairProgress(lease, one),
    sender.recordFairProgress(lease, one),
  ])
  assert.equal(competing.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(
    competing.find((r) => r.status === 'rejected').reason.message,
    'STALE_SCHEDULER_STATE',
  )
  const again = await preview()
  assert.equal(again.base.accounts[0].deficit, 1024)
  assert.deepEqual(
    again.result.service.map((s) => s.eventId),
    [e.expectedEventId],
  )
  assert.equal((await sender.funds(account)).activeUpperReservations, 0n)
  assert.equal(
    (
      await pool.query(
        'SELECT id FROM publisher.nonce_families WHERE context_id=$1',
        [ctx],
      )
    ).rowCount,
    0,
  )
  assert.equal((await store.admit(e)).admissionState, 'QUEUED')
})

test('PostgreSQL commit notifications train complete monotonic bins and durable adaptive WAIT discards tentative service debits', async (t) => {
  const { randomUUID } = await import('node:crypto')
  const { claimSender, provisionSender } = await import(
    '../dist/sender-account.js'
  )
  const { DispatchStore } = await import('../dist/dispatch-store.js')
  const { ArrivalObserver } = await import('../dist/arrival-observer.js')
  const { discoverWeightedPlan } = await import('../dist/queue-plan.js')
  const { decideWait } = await import('@blobbus/scheduler')
  const { pool, owner, ctx, store, signed } = await setup(t, 55, {
    scheduler: { algorithm: 'blobbus_v1', weights: {} },
  })
  const account = await provisionSender(
    owner,
    ctx,
    '0x' + '34'.repeat(20),
    '0',
    '1000000000',
  )
  const lease = await claimSender(pool, account, randomUUID())
  const sender = new DispatchStore(
    pool,
    ctx,
    store.manifest,
    store.config.digest,
  )
  let clock = 0
  const observer = new ArrivalObserver(pool, ctx, () => clock)
  await observer.connect()
  try {
    const header = (n) => ({
      number: BigInt(n),
      hash: '0x' + n.toString(16).padStart(64, '0'),
    })
    const canonical = async (_method, [height]) =>
      header(Number(BigInt(height)))
    let previous = '0x' + '00'.repeat(32),
      state
    for (let bin = 0; bin < 5; bin++) {
      const e = await signed({
        sequence: String(bin + 1),
        previousEventId: previous,
      })
      observer.startTick()
      await store.admit(e)
      await observer.sleep(1000)
      assert.equal((await store.admit(e)).result, 'DUPLICATE')
      previous = e.expectedEventId
      clock += 1000
      state = await observer.sample(header(bin + 1), 100n, 10n, canonical)
    }
    assert.equal(state.bins, 5)
    assert.equal(state.feeSamples, 3)
    assert.equal(state.rate, 704n)
    const snapshot = await discoverWeightedPlan(pool, ctx, new Date(), {})
    const input = {
      nowMs: Date.now(),
      guardMs: 2000,
      globalMinimumDeadlineMs: snapshot.globalMinimumDeadlineMs,
      marginalBytes: snapshot.result.encodedBytes - 224,
      recordLimitReached: false,
      quoteFresh: true,
      flush: false,
      highWatermark: false,
      quote: {
        executionPrice: 100n,
        maxFeePerGas: 120n,
        blobBaseFee: 10n,
        maxFeePerBlobGas: 15n,
        networkGasCap: 1000000n,
        blobGasPerBlob: 131072n,
      },
      funds: { ...(await sender.funds(account)), balance: 1000000000n },
      calldata: { gasEstimate: 100000n, gasLimit: 120000n },
      blob: { gasEstimate: 30000n, gasLimit: 35000n },
    }
    const decision = decideWait(state, input),
      prediction = { version: 'ewma-v1', state, input, decision }
    assert.equal(decision.action, 'WAIT')
    assert.equal(
      await sender.recordWait(lease, snapshot, prediction, 100000),
      true,
    )
    await assert.rejects(
      sender.recordWait(lease, snapshot, prediction, 100000),
      /STALE_SCHEDULER_STATE/,
    )
    const next = await discoverWeightedPlan(pool, ctx, new Date(), {})
    assert.deepEqual(next.base, snapshot.base)
    assert.equal(
      (
        await pool.query(
          'SELECT * FROM publisher.nonce_families WHERE context_id=$1',
          [ctx],
        )
      ).rowCount,
      0,
    )
    assert.equal((await sender.funds(account)).activeUpperReservations, 0n)
    const logged = await pool.query(
      'SELECT decision FROM publisher.scheduler_waits WHERE context_id=$1',
      [ctx],
    )
    assert.equal(logged.rowCount, 1)
    assert.equal(
      logged.rows[0].decision.prediction.decision.reason,
      'EXPECTED_SAVINGS',
    )
    await owner.query(
      'UPDATE publisher.queue_items SET deadline_at=accepted_at WHERE context_id=$1 AND sequence=5',
      [ctx],
    )
    assert.equal(
      await sender.recordWait(lease, next, prediction, 100000),
      false,
    )
    const reorg = await observer.sample(header(2), 50n, 5n, async () => null)
    assert.equal(reorg.bins, 0)
    assert.equal(reorg.feeSamples, 1)
  } finally {
    observer.close()
  }
})

test('An idle sender detects a mined nonce outside the restored ledger and preserves its halt on a later poll', async (t) => {
  const { randomUUID } = await import('node:crypto')
  const { claimSender, provisionSender } = await import(
    '../dist/sender-account.js'
  )
  const { dispatchTick } = await import('../dist/dispatch-worker.js')
  const { DispatchStore } = await import('../dist/dispatch-store.js')
  const { owner, pool, ctx, store } = await setup(t, 240)
  const payer = '0x' + '44'.repeat(20)
  const account = await provisionSender(owner, ctx, payer, '3', '10000')
  const lease = await claimSender(pool, account, randomUUID())
  const sender = new DispatchStore(
    pool,
    ctx,
    store.manifest,
    store.config.digest,
  )
  let nonce = '0x3'
  const network = {
    payer,
    checkDeployment: async () => {},
    rpc: async (method, params) => {
      assert.equal(method, 'eth_getTransactionCount')
      assert.deepEqual(params, [payer, 'latest'])
      return nonce
    },
    sign: () => assert.fail('unexpected signing'),
  }
  assert.equal((await dispatchTick(sender, lease, network)).state, 'EMPTY')
  nonce = '0x4'
  assert.equal(
    (await dispatchTick(sender, lease, network)).state,
    'UNEXPECTED_NONCE_CONSUMED',
  )
  nonce = '0x3'
  assert.equal(
    (await dispatchTick(sender, lease, network)).state,
    'UNEXPECTED_NONCE_CONSUMED',
  )
  assert.deepEqual(
    (
      await pool.query(
        'SELECT next_nonce,paused_reason FROM publisher.signer_accounts WHERE id=$1',
        [account],
      )
    ).rows,
    [{ next_nonce: '3', paused_reason: 'UNEXPECTED_NONCE_CONSUMED' }],
  )
})

test('Investigation distinguishes a missing generation at a reserved nonce, rejects changed evidence and keeps observations through a reorg', async (t) => {
  const { randomUUID } = await import('node:crypto')
  const { provisionSender } = await import('../dist/sender-account.js')
  const { investigateNonce, recordNonceEvidence } = await import(
    '../dist/nonce-investigation.js'
  )
  const { owner, pool, ctx, store } = await setup(t, 241)
  const payer = '0x' + '45'.repeat(20),
    account = await provisionSender(owner, ctx, payer, '17', '80000')
  const batch = randomUUID(),
    family = randomUUID(),
    attempt = randomUUID()
  await owner.query(
    `INSERT INTO publisher.batches(id,context_id,batch_hash,batch_bytes,byte_length,message_count,transport,policy_version,decision)
    VALUES($1,$2,$3,$4,1,1,'CALLDATA',1,'{}')`,
    [batch, ctx, Buffer.alloc(32, 1), Buffer.from([42])],
  )
  await owner.query(
    `INSERT INTO publisher.nonce_families(id,context_id,signer_account_id,account_nonce,batch_id,gas_limit) VALUES($1,$2,$3,17,$4,30000)`,
    [family, ctx, account, batch],
  )
  const oldHash = '0x' + '22'.repeat(32)
  await owner.query(
    `INSERT INTO publisher.tx_attempts(id,family_id,generation,state,max_fee,tip,blob_fee,raw_transaction,network_bytes,tx_hash,fence_at_write)
    VALUES($1,$2,0,'UNKNOWN',3,1,0,$3,$3,$4,1)`,
    [attempt, family, Buffer.from([1]), Buffer.from(oldHash.slice(2), 'hex')],
  )
  await owner.query(
    'UPDATE publisher.signer_accounts SET next_nonce=18 WHERE id=$1',
    [account],
  )
  let blockHash = '0x' + '33'.repeat(32),
    txHash = '0x' + '44'.repeat(32),
    headChanged = false,
    badReceipt = false
  const genesis = '0x' + 'fe'.repeat(32),
    headHash = '0x' + 'ab'.repeat(32),
    to = store.manifest.domain.verifyingContract
  const rpc = async (method, params) => {
    if (method === 'eth_getTransactionCount') {
      const n = BigInt(params[1])
      assert.ok(n >= 96n, 'recent transaction should not need genesis history')
      return n >= 98n ? '0x12' : '0x11'
    }
    if (method === 'eth_getBlockByNumber') {
      if (['latest', 'finalized', '0x64'].includes(params[0]))
        return {
          number: '0x64',
          hash: headChanged && params[0] !== 'latest' ? genesis : headHash,
        }
      assert.deepEqual(params, ['0x62', true])
      return {
        number: '0x62',
        hash: blockHash,
        transactions: [
          {
            hash: txHash,
            from: payer,
            to,
            nonce: '0x11',
            blockNumber: '0x62',
            blockHash,
            transactionIndex: '0x0',
            input: '0xabcd',
          },
        ],
      }
    }
    assert.equal(method, 'eth_getTransactionReceipt')
    return {
      from: payer,
      to,
      transactionHash: txHash,
      blockHash: badReceipt ? genesis : blockHash,
      blockNumber: '0x62',
      transactionIndex: '0x0',
      status: '0x0',
      effectiveGasPrice: '0x3',
      gasUsed: '0x5208',
    }
  }
  const inspect = (requested) =>
    investigateNonce(pool, rpc, store.manifest, ctx, account, '0', requested)
  await assert.rejects(inspect('18'), /NONCE_OUTSIDE_MINED_RANGE/)
  badReceipt = true
  await assert.rejects(inspect(), /RPC_CONTRADICTION/)
  badReceipt = false
  headChanged = true
  await assert.rejects(inspect(), /HEAD_CHANGED/)
  headChanged = false
  const report = await inspect()
  assert.equal(report.state, 'UNEXPECTED_NONCE_CONSUMED')
  assert.equal(report.evidence.receiptStatus, 'REVERT')
  assert.equal(report.evidence.actualWei, '63000')
  const first = await recordNonceEvidence(pool, report, 'dr-a', genesis)
  assert.deepEqual(
    await recordNonceEvidence(pool, report, 'dr-b', genesis),
    first,
  )
  txHash = '0x' + '55'.repeat(32)
  await assert.rejects(
    recordNonceEvidence(pool, await inspect(), 'dr-b', genesis),
    /RECOVERY_EVIDENCE_CONTRADICTION/,
  )
  blockHash = '0x' + '66'.repeat(32)
  await recordNonceEvidence(pool, await inspect(), 'dr-b', genesis)
  txHash = oldHash
  const known = await inspect()
  assert.equal(known.state, 'KNOWN_MINED_GENERATION')
  await assert.rejects(
    recordNonceEvidence(pool, known, 'dr-b', genesis),
    /NO_MISSING_NONCE_EVIDENCE/,
  )
  const result = await pool.query(
    `SELECT a.next_nonce,a.paused_reason,(SELECT count(*)::int FROM publisher.recovery_nonce_observations WHERE signer_account_id=a.id) observations,
    (SELECT count(*)::int FROM publisher.budget_ledger WHERE account_id=a.id) debits FROM publisher.signer_accounts a WHERE id=$1`,
    [account],
  )
  assert.deepEqual(result.rows, [
    {
      next_nonce: '18',
      paused_reason: 'UNEXPECTED_NONCE_CONSUMED',
      observations: 2,
      debits: 0,
    },
  ])
  for (const sql of [
    'UPDATE publisher.recovery_nonce_observations SET source_id=source_id',
    'DELETE FROM publisher.recovery_nonce_observations',
  ])
    await assert.rejects(pool.query(sql), { code: '42501' })
  const { auditRecoveryBudget } = await import('../dist/recovery-budget.js')
  const audit = () =>
    auditRecoveryBudget(pool, rpc, store.manifest, ctx, account, '0', {})
  const unbooked = await audit()
  assert.equal(unbooked.entries[0].status, 'AWAITING_SETTLEMENT')
  assert.equal(unbooked.entries[0].signedContextId, ctx)
  assert.equal(unbooked.pageUnattributedWei, '0')
  assert.equal(unbooked.needsReview, true)
  await owner.query(
    `INSERT INTO publisher.receipt_observations(attempt_id,block_hash,block_number,success,gas_used,gas_price,blob_gas_used,blob_gas_price,actual_wei,canonical,finalized)
    VALUES($1,$2,98,false,21000,3,0,0,63000,true,true)`,
    [attempt, Buffer.from(blockHash.slice(2), 'hex')],
  )
  await owner.query(
    "UPDATE publisher.nonce_families SET resolution='FINAL_REVERT' WHERE id=$1",
    [family],
  )
  assert.equal((await audit()).entries[0].status, 'LEDGER_MISMATCH')
  await owner.query(
    `INSERT INTO publisher.budget_ledger(context_id,account_id,family_id,attempt_id,kind,amount_wei)
     SELECT $1,$2,$3,$4,kind,amount FROM (VALUES ('RESERVE',70000),('RELEASE',70000),('ACTUAL',63000)) AS charges(kind,amount)`,
    [ctx, account, family, attempt],
  )
  const unsynced = await audit()
  assert.equal(unsynced.entries[0].status, 'MATCHED')
  assert.equal(unsynced.budget.countersMatch, false)
  assert.equal(unsynced.needsReview, true)
  await owner.query(
    'UPDATE publisher.sender_budgets SET finalized_wei=63000 WHERE context_id=$1 AND account_id=$2',
    [ctx, account],
  )
  const matched = await audit()
  assert.equal(matched.pagePaidWei, '63000')
  assert.equal(matched.pageMatchedContextWei, '63000')
  assert.equal(matched.needsReview, false)
  assert.equal(matched.pausedReason, 'UNEXPECTED_NONCE_CONSUMED')
  blockHash = genesis
  const disputed = await audit()
  assert.equal(disputed.entries[0].status, 'FINALIZED_HISTORY_CONFLICT')
  assert.equal(disputed.needsReview, true)
  assert.equal(disputed.pageMatchedContextWei, '0')
  await owner.query(
    'UPDATE publisher.receipt_observations SET finalized=false WHERE attempt_id=$1',
    [attempt],
  )
  assert.equal((await audit()).history.debitWithoutFinalReceipt, true)
  await owner.query(
    'UPDATE publisher.receipt_observations SET finalized=true WHERE attempt_id=$1',
    [attempt],
  )
  const shortChain = (method, params) =>
    method === 'eth_getTransactionCount' ? '0x11' : rpc(method, params)
  const missing = await auditRecoveryBudget(
    pool,
    shortChain,
    store.manifest,
    ctx,
    account,
    '0',
    {},
  )
  assert.equal(missing.entries.length, 0)
  assert.equal(missing.history.finalReceiptOutsideNonceRange, true)
  assert.equal(missing.needsReview, true)
})

test('Finalized audit pins every page, counts failed and unknown payments and never assigns unknown costs to the selected app', async (t) => {
  const { provisionSender } = await import('../dist/sender-account.js')
  const { auditRecoveryBudget, auditAllRecoveryCosts } = await import(
    '../dist/recovery-budget.js'
  )
  const { createHash } = await import('node:crypto')
  const { owner, pool, ctx, store } = await setup(t, 242)
  const payer = '0x' + '49'.repeat(20)
  const account = await provisionSender(owner, ctx, payer, '0', '80000')
  const hex = (n) => '0x' + n.toString(16)
  const hash = (n) => '0x' + n.toString(16).padStart(64, '0')
  let tag = 3,
    unavailable = false,
    disputed = false
  const price = 10000000000000001n
  const rpc = async (method, params) => {
    if (method === 'eth_getTransactionCount')
      return hex(Math.min(Number(BigInt(params[1])), 3))
    if (method === 'eth_getTransactionReceipt') {
      const height = Number(BigInt(params[0])) - 100
      return {
        from: payer,
        to: null,
        transactionHash: params[0],
        blockNumber: hex(height),
        blockHash: hash(height),
        transactionIndex: '0x0',
        status: height === 2 ? '0x0' : '0x1',
        gasUsed: '0x5208',
        effectiveGasPrice: hex(price),
      }
    }
    assert.equal(method, 'eth_getBlockByNumber')
    if (params[0] === 'finalized' && unavailable) return null
    const height = params[0] === 'finalized' ? tag : Number(BigInt(params[0]))
    return {
      number: hex(height),
      hash: disputed && params[0] === '0x3' ? hash(99) : hash(height),
      transactions: params[1]
        ? [
            {
              from: payer,
              to: null,
              transactionIndex: '0x0',
              nonce: hex(height - 1),
              input: '0x',
              hash: hash(height + 100),
              blockHash: hash(height),
              blockNumber: hex(height),
            },
          ]
        : [],
    }
  }
  const audit = (options) =>
    auditRecoveryBudget(pool, rpc, store.manifest, ctx, account, '0', options)
  await assert.rejects(audit({ from: '1' }), /AUDIT_ANCHOR_REQUIRED/)
  await assert.rejects(audit({ limit: '129' }), /AUDIT_PAGE_LIMIT/)
  unavailable = true
  await assert.rejects(audit({}), /FINALITY_UNAVAILABLE/)
  unavailable = false
  const first = await audit({ limit: '1' })
  assert.equal(first.entries[0].status, 'UNKNOWN_TRANSACTION')
  assert.equal(first.entries[0].signedContextId, null)
  assert.equal(first.nextPageNonce, '1')
  assert.equal(first.pageUnattributedWei, String(price * 21000n))
  tag = 5
  const { RpcRequestError } = await import('viem')
  const { locateMinedTransaction } = await import(
    '../dist/nonce-investigation.js'
  )
  const scanned = []
  const pruned = async (method, params) => {
    if (method === 'eth_getTransactionCount')
      throw new RpcRequestError({
        body: { method, params },
        url: 'http://localhost',
        error: {
          code: -32000,
          message: 'historical state ' + 'ae'.repeat(32) + ' is not available',
        },
      })
    if (method === 'eth_getBlockByNumber' && params[1]) scanned.push(params[0])
    return rpc(method, params)
  }
  const fallback = await locateMinedTransaction(pruned, payer, 0n, 3n)
  assert.equal(fallback.blockNumber, '1')
  assert.deepEqual(scanned, ['0x3', '0x2', '0x1'])
  const broken = async () => {
    throw new Error('RPC_UNAVAILABLE')
  }
  await assert.rejects(
    locateMinedTransaction(broken, payer, 0n, 3n),
    /RPC_UNAVAILABLE/,
  )
  await assert.rejects(
    locateMinedTransaction(
      (m, p) =>
        m === 'eth_getBlockByNumber' ? Promise.resolve(null) : pruned(m, p),
      payer,
      0n,
      3n,
    ),
    /RECOVERY_BLOCK_UNAVAILABLE/,
  )
  const pinned = {
    anchorHash: first.anchorHash,
    anchorNumber: first.anchorNumber,
  }
  const last = await audit({ ...pinned, from: first.nextPageNonce })
  assert.equal(last.nextPageNonce, null)
  assert.deepEqual(
    last.entries.map((e) => e.nonce),
    ['1', '2'],
  )
  assert.equal(last.entries[0].receiptStatus, 'REVERT')
  assert.equal(last.pagePaidWei, String(price * 42000n))
  assert.equal(last.pageMatchedContextWei, '0')
  assert.equal(last.budget.finalizedWei, '0')
  await assert.rejects(
    audit({ ...pinned, from: '4' }),
    /AUDIT_NONCE_OUT_OF_RANGE/,
  )
  await assert.rejects(
    audit({ ...pinned, anchorNumber: '6' }),
    /AUDIT_ANCHOR_NOT_FINALIZED/,
  )
  disputed = true
  await assert.rejects(audit(pinned), /FINALITY_SOURCE_MISMATCH/)
  disputed = false
  const lines = []
  const full = await auditAllRecoveryCosts(
    pool,
    rpc,
    store.manifest,
    ctx,
    account,
    '0',
    { ...pinned, limit: '1' },
    async (line) => {
      lines.push(line)
      if (lines.length === 1) {
        await owner.query(
          'UPDATE publisher.sender_budgets SET reserved_wei=42,revision=revision+1 WHERE context_id=$1 AND account_id=$2',
          [ctx, account],
        )
      }
    },
  )
  assert.equal(full.kind, 'END')
  assert.equal(full.pages, '3')
  assert.equal(full.entries, '3')
  assert.equal(full.paidWei, String(price * 63000n))
  assert.equal(full.unattributedWei, full.paidWei)
  assert.equal(full.needsReview, true)
  assert.equal(
    full.pagesSha256,
    createHash('sha256').update(lines.join('')).digest('hex'),
  )
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).page.budget.reservedWei),
    ['0', '0', '0'],
  )
  assert.equal((await audit({ ...pinned })).budget.reservedWei, '42')
  await assert.rejects(
    auditAllRecoveryCosts(
      pool,
      rpc,
      store.manifest,
      ctx,
      account,
      '0',
      { ...pinned, from: '1' },
      async () => {},
    ),
    /FULL_AUDIT_REQUIRES_INITIAL_NONCE/,
  )
  const partial = []
  await assert.rejects(
    auditAllRecoveryCosts(
      pool,
      rpc,
      store.manifest,
      ctx,
      account,
      '0',
      { ...pinned, limit: '1' },
      async (line) => {
        partial.push(JSON.parse(line))
        disputed = true
      },
    ),
    /FINALITY_SOURCE_MISMATCH/,
  )
  assert.deepEqual(
    partial.map((record) => record.kind),
    ['PAGE'],
  )
})

test('Safe flush binds one decision to its receipt and preserves runtime pauses, the nonce and budget ledger', async (t) => {
  const { randomUUID } = await import('node:crypto')
  const { submitFlush, lookupFlush, getRuntime } = await import(
    '../dist/scheduler-flush.js'
  )
  const { dispatchTick } = await import('../dist/dispatch-worker.js')
  const { DispatchStore } = await import('../dist/dispatch-store.js')
  const { claimSender, provisionSender } = await import(
    '../dist/sender-account.js'
  )
  const { flushNetwork } = await import('./flush-network.mjs')
  const { store, ctx, pool, owner, signed } = await setup(t, 243, {
    scheduler: { algorithm: 'blobbus_v1', weights: {} },
  })
  const actor = randomUUID(),
    network = flushNetwork(store.manifest),
    sender = new DispatchStore(pool, ctx, store.manifest, store.config.digest)
  const account = await provisionSender(
    owner,
    ctx,
    network.payer,
    '0',
    '1000000000',
  )
  const lease = await claimSender(pool, account, randomUUID(), 120000)
  const body = async () => ({
    appId: store.manifest.appId,
    expectedRevision: (await getRuntime(store)).revision,
    reason: 'Проверка очереди',
  })
  const submit = async (v, key = randomUUID()) =>
    submitFlush(store, actor, key, v, 'test')
  const tick = () => dispatchTick(sender, lease, network)
  const initial = await body(),
    key = randomUUID()
  const [empty, concurrentRetry] = await Promise.all([
    submit(initial, key),
    submit(initial, key),
  ])
  assert.equal(empty.operationId, concurrentRetry.operationId)
  assert.equal((await submit(initial, key)).operationId, empty.operationId)
  await assert.rejects(
    submit({ ...initial, reason: 'Другая причина' }, key),
    /IDEMPOTENCY_KEY_REUSED/,
  )
  await assert.rejects(submit(initial), /REVISION_CONFLICT/)
  await assert.rejects(submit(await body()), /FLUSH_PENDING/)
  assert.deepEqual(await tick(), { state: 'NO_ELIGIBLE_EVENTS' })
  assert.equal((await submit(initial, key)).result.state, 'NO_ELIGIBLE_EVENTS')
  assert.equal(
    await lookupFlush(store, randomUUID(), empty.operationId),
    undefined,
  )
  const pending = await submit(await body())
  await owner.query(
    'UPDATE publisher.admission_counters SET dispatch_paused=true WHERE context_id=$1',
    [ctx],
  )
  await tick()
  assert.equal(
    (await lookupFlush(store, actor, pending.operationId)).result.reason,
    'RUNTIME_CHANGED',
  )
  await store.admit(await signed({ serviceClass: 2 }))
  await submit(await body())
  assert.deepEqual(await tick(), {
    state: 'BLOCKED',
    reason: 'DISPATCH_PAUSED',
  })
  await owner.query(
    'UPDATE publisher.admission_counters SET dispatch_paused=false WHERE context_id=$1',
    [ctx],
  )
  await submit(await body())
  const normalRpc = network.rpc
  network.rpc = (method, params) =>
    method === 'eth_getTransactionCount' && params[1] === 'pending'
      ? Promise.resolve('0x1')
      : normalRpc(method, params)
  assert.deepEqual(await tick(), {
    state: 'BLOCKED',
    reason: 'NONCE_RECONCILIATION_REQUIRED',
  })
  network.rpc = normalRpc
  await submit(await body())
  network.checkDeployment = async () => {
    throw new Error('DEPLOYMENT_MISMATCH')
  }
  assert.deepEqual(await tick(), {
    state: 'BLOCKED',
    reason: 'DEPLOYMENT_MISMATCH',
  })
  network.checkDeployment = async () => {}
  assert.equal(
    (
      await pool.query(
        'SELECT count(*) AS n FROM publisher.nonce_families WHERE signer_account_id=$1',
        [account],
      )
    ).rows[0].n,
    '0',
  )
  await assert.rejects(
    pool.query('UPDATE publisher.scheduler_flushes SET result=$2 WHERE id=$1', [
      empty.operationId,
      { state: 'BLOCKED', reason: 'FEE_CAP' },
    ]),
    /INVALID_FLUSH_COMPLETION/,
  )
  const selected = await body(),
    prepareKey = randomUUID(),
    op = await submit(selected, prepareKey)
  const { coldPredictor } = await import(
    '../../../packages/scheduler/dist/index.js'
  )
  network.adaptive = {
    observer: { sample: async () => coldPredictor() },
    globalCap: 1000,
  }
  network.fairWeights = {}
  // Inject a failure on the final receipt write in this disposable database.
  // The reservation, scheduler credit, nonce and receipt must roll back together.
  await owner.query(`ALTER TABLE publisher.scheduler_flushes ADD CONSTRAINT test_refuse_prepared
    CHECK (result->>'state' <> 'PREPARED') NOT VALID`)
  try {
    await assert.rejects(tick(), { code: '23514' })
    const {
      rows: [rolledBack],
    } = await pool.query(
      `SELECT a.next_nonce,b.reserved_wei,
      (SELECT count(*)::int FROM publisher.nonce_families WHERE id=$2) AS families,
      (SELECT state FROM publisher.queue_items WHERE context_id=$3 LIMIT 1) AS queue_state
      FROM publisher.signer_accounts a JOIN publisher.sender_budgets b ON b.account_id=a.id WHERE a.id=$1 AND b.context_id=$3`,
      [account, op.operationId, ctx],
    )
    assert.deepEqual(rolledBack, {
      next_nonce: '0',
      reserved_wei: '0',
      families: 0,
      queue_state: 'QUEUED',
    })
    assert.equal((await submit(selected, prepareKey)).status, 'PENDING')
  } finally {
    await owner.query(
      'ALTER TABLE publisher.scheduler_flushes DROP CONSTRAINT test_refuse_prepared',
    )
  }
  assert.deepEqual(await tick(), {
    state: 'PREPARED',
    familyId: op.operationId,
  })
  const receipt = await submit(selected, prepareKey)
  assert.deepEqual(receipt.result, {
    state: 'PREPARED',
    familyId: op.operationId,
  })
  const {
    rows: [snapshot],
  } = await pool.query(
    `SELECT a.next_nonce,b.reserved_wei,t.state,t.tx_hash,s.decision
    FROM publisher.nonce_families f JOIN publisher.batches s ON s.id=f.batch_id JOIN publisher.signer_accounts a ON a.id=f.signer_account_id
    JOIN publisher.sender_budgets b ON b.context_id=f.context_id AND b.account_id=a.id JOIN publisher.tx_attempts t ON t.family_id=f.id WHERE f.id=$1`,
    [op.operationId],
  )
  assert.equal(snapshot.next_nonce, '1')
  assert(BigInt(snapshot.reserved_wei) > 0n)
  assert.equal(snapshot.state, 'PREPARED')
  assert.equal(snapshot.tx_hash, null)
  assert.equal(snapshot.decision.prediction.input.flush, true)
  assert.equal(snapshot.decision.prediction.decision.reason, 'OPERATOR_FLUSH')
})

test('Runtime commands preserve the intake transaction, actor scope, revision and sender HALT', async (t) => {
  const { randomUUID } = await import('node:crypto')
  const {
    submitRuntime,
    lookupRuntime,
    confirmRuntimeCommands,
    contextRuntime,
    finishResume,
  } = await import('../dist/runtime-control.js')
  const { getRuntime } = await import('../dist/scheduler-flush.js')
  const { provisionSender, claimSender } = await import(
    '../dist/sender-account.js'
  )
  const { dispatchTick } = await import('../dist/dispatch-worker.js')
  const { DispatchStore } = await import('../dist/dispatch-store.js')
  const { flushNetwork } = await import('./flush-network.mjs')
  const { store, ctx, pool, owner, signed } = await setup(t, 247)
  const { manifest } = store
  const actor = randomUUID()
  const req = async (target) => ({
    appId: manifest.appId,
    reason: 'Сверка режима приёма',
    target,
    expectedRevision: (await getRuntime(store)).revision,
  })
  const submit = (action, body, key = randomUUID()) =>
    submitRuntime(store, actor, action, key, body, 'runtime-qualification')
  const original = await getRuntime(store)
  assert.deepEqual(
    Object.keys(original).sort(),
    ['appId', 'revision', 'dispatchPaused', 'intakePaused'].sort(),
  )
  await owner.query(
    "ALTER TABLE publisher.runtime_commands ADD CONSTRAINT forced_runtime_failure CHECK(request_id<>'runtime-qualification') NOT VALID",
  )
  try {
    await assert.rejects(submit('pause', await req('both')), { code: '23514' })
    assert.deepEqual(await getRuntime(store), original)
  } finally {
    await owner.query(
      'ALTER TABLE publisher.runtime_commands DROP CONSTRAINT forced_runtime_failure',
    )
  }
  const command = await req('intake'),
    key = randomUUID()
  const [one, two] = await Promise.all([
    submit('pause', command, key),
    submit('pause', command, key),
  ])
  assert.equal(one.operationId, two.operationId)
  const paused = await getRuntime(store)
  assert.equal(paused.intakePaused, true)
  assert.equal(paused.dispatchPaused, false)
  assert.equal(BigInt(paused.revision), BigInt(original.revision) + 1n)
  const event = await signed({ serviceClass: 2 })
  await assert.rejects(store.admit(event), { code: 'INTAKE_PAUSED' })
  assert.equal(
    await lookupRuntime(store, randomUUID(), one.operationId),
    undefined,
  )
  await confirmRuntimeCommands(store)
  assert.deepEqual(
    (await submit('pause', command, key)).result,
    await contextRuntime(store),
  )
  await assert.rejects(submit('resume', await req('dispatch')), {
    code: 'SENDER_NOT_CONFIGURED',
  })
  await submit('resume', await req('intake'))
  assert.equal((await store.admit(event)).result, 'ACCEPTED')
  await confirmRuntimeCommands(store)
  const net = flushNetwork(manifest)
  const id = await provisionSender(owner, ctx, net.payer, '0', '1000', net.fees)
  const lease = await claimSender(pool, id, randomUUID(), 60000)
  const sender = new DispatchStore(pool, ctx, manifest, store.config.digest)
  await submit('pause', await req('both'))
  for (const reason of [
    'FINALIZED_HISTORY_CONFLICT',
    'UNEXPECTED_NONCE_CONSUMED',
    'RECONCILE_REQUIRED',
  ]) {
    await owner.query(
      'UPDATE publisher.signer_accounts SET paused_reason=$2 WHERE id=$1',
      [id, reason],
    )
    await assert.rejects(submit('resume', await req('intake')), {
      code: reason,
    })
    assert.equal((await contextRuntime(store)).halt, reason)
  }
  // Isolated fixture recovery restores the previous account state.
  await owner.query(
    'UPDATE publisher.signer_accounts SET paused_reason=NULL WHERE id=$1',
    [id],
  )
  const op = await submit('resume', await req('both'))
  await assert.rejects(submit('resume', await req('dispatch')), {
    code: 'RESUME_PENDING',
  })
  const mismatch = {
    ...net,
    rpc: (method, params) =>
      method === 'eth_getTransactionCount' && params[1] === 'pending'
        ? Promise.resolve('0x4')
        : net.rpc(method, params),
  }
  assert.equal(
    (await dispatchTick(sender, lease, mismatch)).state,
    'RESUME_CHECKED',
  )
  assert.equal(
    (await lookupRuntime(store, actor, op.operationId)).error,
    'NONCE_RECONCILIATION_REQUIRED',
  )
  assert.equal((await contextRuntime(store)).dispatchPaused, true)
  const check = await submit('resume', await req('both'))
  const wrong = { ...net, payer: '0x' + 'ff'.repeat(20) }
  assert.equal(
    (await dispatchTick(sender, lease, wrong)).state,
    'RESUME_CHECKED',
  )
  assert.equal(
    (await lookupRuntime(store, actor, check.operationId)).error,
    'SENDER_CONFIGURATION_MISMATCH',
  )
  assert.equal((await contextRuntime(store)).intakePaused, true)
  const final = await submit('resume', await req('both'))
  const secondary = await provisionSender(
    owner,
    ctx,
    '0x' + 'ac'.repeat(20),
    '0',
    '1',
  )
  await owner.query("UPDATE publisher.signer_accounts SET paused_reason='UNEXPECTED_NONCE_CONSUMED' WHERE id=$1",[secondary])
  assert.equal((await contextRuntime(store)).halt,null)
  const secondaryLease = await claimSender(pool, secondary, randomUUID(), 60000)
  await finishResume(sender, secondaryLease, final.operationId, undefined, 0n)
  assert.equal(
    (await lookupRuntime(store, actor, final.operationId)).status,
    'PENDING',
  )
  await owner.query(
    'UPDATE publisher.signer_accounts SET lease_until=clock_timestamp() WHERE id=$1',
    [id],
  )
  const successor = await claimSender(pool, id, randomUUID(), 60000)
  assert.ok(BigInt(successor.token) > BigInt(lease.token))
  await assert.rejects(
    finishResume(sender, lease, final.operationId, undefined, 0n),
    /LEASE_LOST/,
  )
  assert.equal((await getRuntime(store)).dispatchPaused, true)
  const recovered = new DispatchStore(pool, ctx, manifest, store.config.digest)
  assert.equal(
    (await dispatchTick(recovered, successor, net)).state,
    'RESUME_CHECKED',
  )
  assert.equal(
    (await lookupRuntime(store, actor, final.operationId)).result
      .dispatchPaused,
    false,
  )
  const audit = await pool.query(
    'SELECT actor_id,request_id,reason FROM publisher.runtime_commands WHERE context_id=$1',
    [ctx],
  )
  assert.ok(
    audit.rows.length >= 6 &&
      audit.rows.every(
        (r) =>
          r.actor_id === actor &&
          r.request_id === 'runtime-qualification' &&
          r.reason === command.reason,
      ),
  )
})

test('T-NFR-003 sender waits for takeover and reconciles signed submission before announcing readiness', async t => {
  const { qualifySenderRestart } = await import('./restart-sender.mjs')
  await qualifySenderRestart(t, await setup(t, 180))
})
