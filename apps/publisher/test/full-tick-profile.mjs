// T-NFR-002. Only the SQL fixture cluster and the RPC observations are local to this test.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import test from 'node:test'
import { URL } from 'node:url'
import pg from 'pg'
import { bytesToHex, numberToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { loadApplicationManifest, sha256Hex } from '@blobbus/config'
import { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import { prepareElectraKzg } from '@blobbus/chain'
import { migrateStore } from '@blobbus/db/migrations'
import { hashEvent, hashPayload } from '@blobbus/protocol'
import { replayWeighted } from '@blobbus/scheduler'
import { AdmissionStore } from '../dist/admission.js'
import { ArrivalObserver } from '../dist/arrival-observer.js'
import { DispatchStore } from '../dist/dispatch-store.js'
import { dispatchTick } from '../dist/dispatch-worker.js'
import {
  admissionPolicy,
  defaultPolicy,
  provisionContext,
} from '../dist/policy.js'
import { cancelPrepared } from '../dist/reconciliation.js'
import {
  claimSender,
  provisionSender,
  renewSender,
} from '../dist/sender-account.js'
import { checkSignedIntent } from './tick-signed-intent.mjs'
import { profileTick } from './tick-cpu-profile.mjs'
import { schedulerQueryPlans } from './scheduler-query-plans.mjs'
import { observeDiscovery } from './discovery-scans.mjs'
import { hostProfile } from './nfr-host.mjs'
import { runtimeIdentity, changedRuntime } from './nfr-runtime.mjs'

const hex32 = (n) => numberToHex(n, { size: 32 })
const data = (name) =>
  JSON.parse(
    readFileSync(new URL('../../../fixtures/gpu-v1/' + name, import.meta.url)),
  )
const manifestTemplate = data('application.json')
const template = data('event.json')
const schemas = new Map(
  manifestTemplate.schemas.map(({ file }) => [
    file,
    readFileSync(
      new URL('../../../packages/config/schemas/' + file, import.meta.url),
    ),
  ]),
)
const accounts = Array.from({ length: 20 }, (_, i) =>
  privateKeyToAccount(hex32(i + 1)),
)
const payer = privateKeyToAccount(hex32(999))
const producerLanes = Array.from({ length: 400 }, (_, i) => ({
  producer: accounts[i % accounts.length].address.toLowerCase(),
  producerEpoch: '0',
  streamId: hex32(i + 1),
  serviceClasses: [2],
}))
const bytes = Buffer.from(
  JSON.stringify({ ...manifestTemplate, allowedProducerEpochs: producerLanes }),
)
const manifest = loadApplicationManifest(bytes, sha256Hex(bytes), schemas)
const config = admissionPolicy(manifest, defaultPolicy)

async function seed(admission, count) {
  const heads = producerLanes.map(() => hex32(0))
  const original = JSON.parse(
    Buffer.from(template.payload.slice(2), 'hex').toString(),
  )
  const lengths = [256, 257, 1024, 8191, 8192]
  const payloads = lengths.map((length) => {
    const raw = Buffer.from(JSON.stringify(original).padEnd(length))
    assert.equal(raw.length, length)
    return { payload: bytesToHex(raw), payloadHash: hashPayload(raw) }
  })
  // Only the current admission and per-lane predecessor digests are retained.
  for (let n = 0; n < count; n++) {
    const i = n % producerLanes.length
    const sequence = BigInt(Math.floor(n / producerLanes.length) + 1)
    const { producer, streamId } = producerLanes[i]
    const { payload, payloadHash } =
      payloads[(i + Number(sequence)) % lengths.length]
    const e = {
      ...template,
      producer,
      streamId,
      sequence: String(sequence),
      producerEpoch: '0',
      payload,
      previousEventId: heads[i],
    }
    const id = hashEvent(manifest.domain, {
      ...e,
      sequence,
      producerEpoch: 0n,
      createdAtMs: BigInt(e.createdAtMs),
      payloadHash,
    })
    const receipt = await admission.admit({
      ...e,
      expectedEventId: id,
      signature: await accounts[i % accounts.length].sign({ hash: id }),
    })
    assert.equal(receipt.result, 'ACCEPTED')
    heads[i] = id
    if ((n + 1) % 10000 === 0)
      process.stderr.write(`admitted ${n + 1}/${count}\n`)
  }
  return lengths
}

const header = {
  number: '0x1',
  hash: hex32(101),
  gasLimit: '0x1c9c380',
  baseFeePerGas: '0x1',
}
async function rpc(method) {
  switch (method) {
    case 'eth_chainId':
      return numberToHex(manifest.domain.chainId)
    case 'eth_getBlockByNumber':
      return header
    case 'eth_blockNumber':
      return header.number
    case 'eth_estimateGas':
      return '0x186a0'
    case 'eth_getBalance':
      return '0x100000000000'
    case 'eth_feeHistory':
      return { oldestBlock: '0x1', baseFeePerBlobGas: ['0x1', '0x1'] }
    case 'eth_getTransactionCount':
      return '0x0'
    default:
      throw new Error('unexpected RPC ' + method)
  }
}

// idx_tup_read includes index-only reads. Heap fetches from those indexes are
// intentionally not added a second time. Counts cover the entire worker transaction series.
async function rowCounters(worker, metrics) {
  await metrics.query('SELECT pg_stat_force_next_flush()')
  await worker.query('SELECT pg_stat_force_next_flush()')
  const { rows } =
    await metrics.query(`SELECT t.relname, t.seq_tup_read::text AS sequential,
    coalesce((SELECT sum(i.idx_tup_read) FROM pg_stat_all_indexes i WHERE i.relid=t.relid),0)::text AS indexed
    FROM pg_stat_all_tables t WHERE t.schemaname='publisher' ORDER BY t.relname`)
  return new Map(
    rows.map((r) => [r.relname, Number(r.sequential) + Number(r.indexed)]),
  )
}

test('measure complete production dispatch decisions on a durably admitted queue', async (t) => {
  const runtimeAtStart = runtimeIdentity()
  const smoke = process.env.BB_NFR_SMOKE === '1'
  const diagnostic = process.env.BB_NFR_FULL_DIAGNOSTIC === '1'
  assert(!(smoke && diagnostic), 'choose one campaign size')
  const mode = smoke ? 'smoke' : diagnostic ? 'full-diagnostic' : 'reference'
  const requiredTransport = process.env.BB_NFR_REQUIRED_TRANSPORT
  assert(
    requiredTransport === undefined ||
      ((smoke || diagnostic) && ['CALLDATA', 'BLOB'].includes(requiredTransport)),
    'a fixed transport requires a diagnostic profile and CALLDATA or BLOB',
  )
  const signLast = process.env.BB_NFR_SIGN_LAST === '1'
  assert(!signLast || smoke, 'signing the final sample requires smoke mode')
  const count = smoke ? 400 : 100000
  const smokeTicks = process.env.BB_NFR_SMOKE_TICKS
  assert(
    smokeTicks === undefined ||
      (smoke && /^(?:[1-9]|[1-9][0-9]|100)$/.test(smokeTicks)),
    'BB_NFR_SMOKE_TICKS must be 1–100 and requires smoke mode',
  )
  const ticks = smoke ? Number(smokeTicks ?? 4) : 600
  const output = process.env.BB_NFR_OUTPUT
  assert(output, 'BB_NFR_OUTPUT must name a new report')
  const { profile, referenceSize } = hostProfile()
  if (mode === 'reference')
    assert(
      referenceSize,
      'full qualification requires the reference CPU, memory and SSD',
    )
  const owner = new pg.Pool({ user: 'bb_test_migrator', max: 1 })
  const worker = new pg.Pool({ user: 'bb_test_publisher', max: 1 })
  const listen = new pg.Pool({ user: 'bb_test_publisher', max: 1 })
  const metrics = new pg.Pool({ user: 'bb_test_admin', max: 1 })
  t.after(() =>
    Promise.all([owner.end(), worker.end(), listen.end(), metrics.end()]),
  )
  await migrateStore(owner, 'publisher')
  const ctx = await provisionContext(owner, manifest, config, '0')
  const account = await provisionSender(
    owner,
    ctx,
    payer.address.toLowerCase(),
    '0',
    '100000000000',
  )
  const settings = (
    await worker.query(`SELECT current_setting('fsync') AS fsync,
    current_setting('synchronous_commit') AS synchronous_commit, current_setting('full_page_writes') AS full_page_writes`)
  ).rows[0]
  assert.deepEqual(settings, {
    fsync: 'on',
    synchronous_commit: 'on',
    full_page_writes: 'on',
  })
  const seedStart = performance.now()
  const lengths = await seed(
    new AdmissionStore(worker, ctx, manifest, config),
    count,
  )
  const seedMs = performance.now() - seedStart
  const distribution = await owner.query(
    'SELECT queued_count FROM publisher.producer_counters WHERE context_id=$1',
    [ctx],
  )
  assert.equal(distribution.rowCount, 20)
  assert(distribution.rows.every((r) => r.queued_count === count / 20))
  for (const table of [
    'queue_items',
    'lane_queue_heads',
    'event_contents',
    'event_signatures',
    'lanes',
  ]) {
    await metrics.query('ANALYZE publisher.' + table)
  }
  const observer = new ArrivalObserver(listen, ctx)
  await observer.connect()
  const scans = await observeDiscovery(worker)
  // The real store still performs each operation, including its SQL and KZG work.
  const marks = {}
  class TimedStore extends DispatchStore {
    funds(accountId) {
      marks.funds = performance.now()
      return super.funds(accountId)
    }
    prepare(lease, input) {
      marks.prepare = performance.now()
      return super.prepare(lease, input)
    }
  }
  const store = new TimedStore(scans.db, ctx, manifest, config.digest)
  const initStart = performance.now()
  prepareElectraKzg()
  const setupMs = performance.now() - initStart
  const verificationPool = new RecordVerificationPool()
  t.after(() => verificationPool.close())
  const threadStart = performance.now()
  await verificationPool.start()
  const verificationStartupMs = performance.now() - threadStart
  const lease = await claimSender(worker, account, randomUUID(), 60000)
  assert(lease)
  const loadBeforeTicks = loadavg()
  let signedSample
  const samples = []
  const cpuPrefix = process.env.BB_NFR_CPU_PREFIX
  const network = {
    requiredTransport,
    verificationPool,
    fairWeights: {},
    adaptive: { observer, globalCap: config.policy.globalCap },
    relayCheckpoints: true,
    payer: payer.address.toLowerCase(),
    rpc,
    sourceId: 'isolated-observations',
    fees: {
      maxFeePerGas: 4n,
      maxPriorityFeePerGas: 1n,
      maxFeePerBlobGas: 4n,
      maxGasLimit: 30000000n,
      gasMarginBps: 12000n,
    },
    checkDeployment: async () => {},
    sign: async () => {
      throw new Error('unexpected transaction signing')
    },
  }
  try {
    for (let i = 0; i < ticks; i++) {
      await renewSender(worker, lease, 60000)
      const before = await rowCounters(worker, metrics)
      observer.startTick()
      marks.funds = marks.prepare = undefined
      const start = performance.now()
      const result = await profileTick(
        () => dispatchTick(store, lease, network),
        cpuPrefix ? cpuPrefix + '-' + i + '.cpuprofile' : undefined,
      )
      const end = performance.now()
      const elapsedMs = end - start
      const memory = process.memoryUsage()
      const after = await rowCounters(worker, metrics)
      assert.equal(result.state, 'PREPARED')
      const {
        rows: [batch],
      } = await metrics.query(
        `SELECT b.message_count,b.byte_length,b.batch_hash,b.transport,f.blob_versioned_hash,
        b.decision->'selection' AS selection, b.decision->>'algorithm' AS algorithm,
        (SELECT sum(octet_length(e.payload))::int FROM publisher.batch_members m
         JOIN publisher.event_contents e USING(context_id,event_id) WHERE m.batch_id=b.id) AS payload_bytes
        FROM publisher.nonce_families f JOIN publisher.batches b ON b.id=f.batch_id WHERE f.id=$1`,
        [result.familyId],
      )
      assert.equal(batch.algorithm, 'blobbus_v1')
      const {
        initial,
        successors,
        discovered,
        candidatesRead,
        result: decision,
        queueCount,
      } = batch.selection
      if (requiredTransport) assert.equal(batch.transport, requiredTransport)
      if (batch.transport === 'BLOB') {
        assert.equal(batch.blob_versioned_hash?.length, 32)
        assert.equal(batch.blob_versioned_hash[0], 1)
      } else {
        assert.equal(batch.blob_versioned_hash, null)
      }
      assert.equal(queueCount, count)
      assert(
        decision.headsExamined <= 1024 &&
          candidatesRead <= 1024 &&
          initial.length <= 256 &&
          batch.message_count <= 256,
      )
      assert.deepEqual(JSON.parse(JSON.stringify(replayWeighted(batch.selection),
        (_key, value) => typeof value === 'bigint' ? String(value) : value)), decision)
      const rowsRead = Object.fromEntries(
        [...after]
          .map(([table, n]) => [table, n - before.get(table)])
          .filter(([, n]) => n),
      )
      const { startedAt, committedAt, ...discovery } = scans.take()
      const boundaries = [
        start,
        startedAt,
        committedAt,
        marks.funds,
        marks.prepare,
        end,
      ]
      assert(
        boundaries.every(
          (n, i) => Number.isFinite(n) && (i === 0 || n >= boundaries[i - 1]),
        ),
        'incomplete dispatch phase timing',
      )
      const phasesMs = {
        beforeDiscovery: startedAt - start,
        discovery: committedAt - startedAt,
        selectionToVerifiedBatch: marks.funds - committedAt,
        pricingAndPrediction: marks.prepare - marks.funds,
        prepareToCommit: end - marks.prepare,
      }
      assert(
        discovery.rowsRead >= initial.length,
        'discovery scan counters did not cover the heads',
      )
      samples.push({
        phasesMs,
        transport: batch.transport,
        batchHash: bytesToHex(batch.batch_hash),
        blobVersionedHash: batch.blob_versioned_hash
          ? bytesToHex(batch.blob_versioned_hash)
          : null,
        discovery,
        elapsedMs,
        heads: initial.length,
        candidates: decision.headsExamined,
        candidateReads: candidatesRead,
        records: batch.message_count,
        candidateMarginalBytes: [...initial, ...successors, ...discovered.map((entry) => entry.head)].reduce(
          (n, head) => n + head.marginalBytes,
          0,
        ),
        selectedPayloadBytes: batch.payload_bytes,
        batchBytes: batch.byte_length,
        rowsRead,
        rssBytes: memory.rss,
        heapBytes: memory.heapUsed,
      })
      // Outside the timed interval, release only an unsigned PREPARED family.
      if (signLast && i === ticks - 1) {
        // Reopen from durable bytes. Exclude the SQL measurement reads between ticks.
        const reopened = new DispatchStore(worker, ctx, manifest, config.digest)
        const signStart = performance.now()
        const signed = await dispatchTick(reopened, lease, {
          ...network, sign: (hash) => payer.sign({ hash }),
        })
        const signTickMs = performance.now() - signStart
        assert.deepEqual(signed, { state: 'SIGNED', familyId: result.familyId })
        signedSample = {
          ...await checkSignedIntent(metrics, result.familyId, payer.address),
          signTickMs, prepareTickMs: elapsedMs, activeMs: elapsedMs + signTickMs,
        }
        assert.equal(signedSample.batchHash, bytesToHex(batch.batch_hash))
      } else {
        await cancelPrepared(worker, ctx, lease, result.familyId)
      }
      if ((i + 1) % 100 === 0)
        process.stderr.write(`measured ${i + 1}/${ticks} ticks\n`)
    }
  } finally {
    observer.close()
  }
  const queryPlans = await schedulerQueryPlans(worker, ctx)
  const {
    rows: [final],
  } = await metrics.query(
    "SELECT count(*) AS queued FROM publisher.queue_items WHERE context_id=$1 AND state='QUEUED'",
    [ctx],
  )
  assert.equal(Number(final.queued), count - (signedSample?.records ?? 0))
  const ordered = samples.map((s) => s.elapsedMs).sort((a, b) => a - b)
  const p95Ms = ordered[Math.ceil(ordered.length * 0.95) - 1]
  const report = {
    test: 'T-NFR-002',
    mode,
    requiredTransport: requiredTransport ?? null,
    signedSample,
    referenceSize,
    settings,
    seedMs,
    hostLoadAverage: { beforeTicks: loadBeforeTicks, afterTicks: loadavg() },
    profile,
    rows: count,
    lanes: 400,
    producers: accounts.length,
    payloadSizes: lengths,
    ticks,
    p95Ms,
    thresholdMs: 100,
    setupMs,
    verificationStartupMs,
    verificationThreads: verificationPool.threadCount,
    cpuSampling: Boolean(cpuPrefix),
    maxDiscoveryRows: Math.max(...samples.map((s) => s.discovery.rowsRead)),
    queryPlans,
    rpc: 'fixed local observations; no broadcast',
    inputState:
      'durably admitted; unsigned reservations released between measurements',
    commit: runtimeAtStart.commit,
    trackedChanges: runtimeAtStart.trackedChanges,
    runtimeAtStart,
    runtimeChangedDuringRun: changedRuntime(runtimeAtStart, runtimeIdentity()),
    postgres: (await metrics.query('SHOW server_version')).rows[0]
      .server_version,
    samples,
  }
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  assert.deepEqual(report.runtimeChangedDuringRun, [], 'runtime changed during measurement; raw report retained')
  t.diagnostic(JSON.stringify({ mode: report.mode, rows: count, ticks, p95Ms }))
  if (!smoke) {
    assert(
      report.maxDiscoveryRows <= 4096,
      'discovery scan limit exceeded; plans retained',
    )
    assert(
      p95Ms <= 100,
      'full-tick p95 exceeds 100 ms; raw measurements retained',
    )
  }
})
