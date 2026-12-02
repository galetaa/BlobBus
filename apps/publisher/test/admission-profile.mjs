import { hostProfile } from './nfr-host.mjs'
import { changedRuntime, runtimeIdentity } from './nfr-runtime.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { URL } from 'node:url'
import { gzipSync } from 'node:zlib'
import pg from 'pg'
import { bytesToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { loadApplicationManifest, sha256Hex } from '@blobbus/config'
import { formatApiKey } from '@blobbus/config/api-key'
import { migrateStore } from '@blobbus/db/migrations'
import { hashEvent, hashPayload } from '@blobbus/protocol'
import { AdmissionStore } from '../dist/admission.js'
import { ApiKeyAuth } from '../dist/auth.js'
import {
  admissionPolicy,
  defaultPolicy,
  provisionContext,
} from '../dist/policy.js'
import { publisherServer } from '../dist/server.js'

const width = 32
const producers = 20
const periodMs = 312.5 // 32 independent arrivals per period, 102.4 offered/s.
const root = new URL('../../../', import.meta.url)
const textFile = (path) => readFileSync(path, 'utf8').trim()
const fixture = (name) =>
  JSON.parse(textFile(new URL('fixtures/gpu-v1/' + name, root)))
const hex32 = (n) => '0x' + n.toString(16).padStart(64, '0')

// A sandbox can expose its cgroup membership without mounting that controller.
// Unknown observations stay null; the reference-host qualification is separate.
function cgroupCounter(cgroup, file, pattern = /^(\d+)$/) {
  try {
    const match = pattern.exec(textFile(join(cgroup, file)))
    const value = match ? Number(match[1]) : NaN
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  } catch {
    return null
  }
}

async function setup(owner) {
  const keys = Array.from({ length: producers }, (_, i) =>
    privateKeyToAccount(hex32(i + 1)),
  )
  const lanes = Array.from({ length: width }, (_, i) => ({
    producer: keys[i % producers].address.toLowerCase(),
    producerEpoch: '0',
    streamId: hex32(i + 1),
    serviceClasses: [2],
  }))
  const original = fixture('application.json')
  const bytes = Buffer.from(
    JSON.stringify({ ...original, allowedProducerEpochs: lanes }),
  )
  const schemas = new Map(
    original.schemas.map(({ file }) => [
      file,
      readFileSync(new URL('packages/config/schemas/' + file, root)),
    ]),
  )
  const manifest = loadApplicationManifest(bytes, sha256Hex(bytes), schemas)
  await migrateStore(owner, 'control')
  await migrateStore(owner, 'publisher')
  const tokens = []
  for (const account of keys) {
    const key = randomUUID(),
      user = randomUUID(),
      secret = randomBytes(32)
    await owner.query(
      "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1::uuid,$1::uuid::text,$1::uuid::text,'test','disabled-test-login','{}','operator','ACTIVE')",
      [user],
    )
    await owner.query(
      "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'load test','local-demo')",
      [key, createHash('sha256').update(secret).digest(), user],
    )
    await owner.query(
      "INSERT INTO control.principal_grants VALUES($1,$2,'events:publish',$3,0,2)",
      [
        key,
        Buffer.from(original.appId.slice(2), 'hex'),
        Buffer.from(account.address.slice(2), 'hex'),
      ],
    )
    tokens.push('Bearer ' + formatApiKey(key, secret))
  }
  return { keys, lanes, manifest, tokens }
}

async function prepare({ keys, lanes, manifest }, count) {
  const template = fixture('event.json')
  const payloadTemplate = JSON.parse(
    Buffer.from(template.payload.slice(2), 'hex').toString(),
  )
  const heads = lanes.map(() => hex32(0))
  const events = []
  for (let n = 0; n < count; n++) {
    const i = n % width
    const sequence = BigInt(Math.floor(n / width) + 1)
    const payload = Buffer.from(
      JSON.stringify({ ...payloadTemplate, jobId: 'load-' + n }).padEnd(1024),
    )
    const fields = {
      ...template,
      producer: lanes[i].producer,
      streamId: lanes[i].streamId,
      sequence,
      previousEventId: heads[i],
      producerEpoch: 0n,
      createdAtMs: BigInt(template.createdAtMs) + sequence,
      payloadHash: hashPayload(payload),
    }
    const id = hashEvent(manifest.domain, fields)
    const body = {
      ...template,
      producer: fields.producer,
      streamId: fields.streamId,
      previousEventId: heads[i],
      sequence: String(sequence),
      createdAtMs: String(fields.createdAtMs),
      payload: bytesToHex(payload),
      expectedEventId: id,
      signature: await keys[i % producers].sign({ hash: id }),
    }
    events.push({ id, body: JSON.stringify(body) })
    heads[i] = id
  }
  return events
}

async function runPhase({
  seconds,
  nextOrdinal,
  events,
  tokens,
  origin,
  db,
  cgroup,
}) {
  const total = Math.round((seconds * 1000) / periodMs) * width
  const rows = []
  const waits = {}
  const cpu = () => cgroupCounter(cgroup, 'cpu.stat', /^usage_usec (\d+)$/m)
  const io = async () =>
    (
      await db.query(`SELECT (SELECT wal_bytes FROM pg_stat_wal) AS wal_bytes,
    sum(reads) AS reads,sum(writes) AS writes,sum(fsyncs) AS fsyncs FROM pg_stat_io`)
    ).rows[0]
  const samples = []
  const cpuBefore = cpu(),
    ioBefore = await io()
  const processCpuBefore = process.cpuUsage()
  const startedAt = new Date().toISOString()
  const start = performance.now()
  let issued = 0
  let active = 0,
    peakInFlight = 0
  const cutoff = seconds * 1000
  async function client(i) {
    // One ordered HTTP client per lane. A slow response blocks only that lane.
    for (let batch = 0; batch < total / width; batch++) {
      const due = (batch + i / width) * periodMs
      const remaining = start + due - performance.now()
      if (remaining > 0) await sleep(remaining)
      if (performance.now() - start >= cutoff) break
      const ordinal = nextOrdinal[i]
      nextOrdinal[i] += width
      const event = events[ordinal]
      const sent = performance.now() - start
      active++
      issued++
      peakInFlight = Math.max(peakInFlight, active)
      let status = 0,
        outcome = 'TRANSPORT_ERROR'
      try {
        const response = await globalThis.fetch(origin + '/v1/events', {
          method: 'POST',
          signal: globalThis.AbortSignal.timeout(30000),
          headers: {
            'content-type': 'application/json',
            authorization: tokens[i % producers],
            'x-request-id': String(ordinal),
            'idempotency-key': event.id,
          },
          body: event.body,
        })
        status = response.status
        const receipt = await response.json()
        outcome =
          receipt.result === 'ACCEPTED' && receipt.eventId === event.id
            ? 'ACCEPTED'
            : (receipt.error?.code ?? 'RECEIPT_MISMATCH')
      } catch (error) {
        outcome = error.code ?? 'TRANSPORT_ERROR'
      } finally {
        active--
      }
      rows.push([
        ordinal,
        sent,
        performance.now() - start,
        status,
        outcome,
        null,
        due,
      ])
    }
  }
  async function sampleWaits() {
    for (let due = 73; due < cutoff; due += 997) {
      await sleep(Math.max(0, start + due - performance.now()))
      const { rows: activities } =
        await db.query(`SELECT COALESCE(wait_event_type || '/' || wait_event,'CPU_OR_RUNNABLE') AS label, count(*)::int AS n
        FROM pg_stat_activity WHERE usename IN ('bb_test_intake_auth','bb_test_publisher') AND state='active' GROUP BY 1`)
      for (const { label, n } of activities)
        waits[label] = (waits[label] ?? 0) + n
      const elapsed = performance.now() - start
      const scheduledByNow = Math.min(
        total,
        Math.floor((elapsed * width) / periodMs) + 1,
      )
      samples.push({
        ms: Math.round(elapsed),
        activeRequests: active,
        clientBacklog: Math.max(0, scheduledByNow - issued),
        rss: process.memoryUsage.rss(),
        cgroupMemory: cgroupCounter(cgroup, 'memory.current'),
      })
    }
  }
  await Promise.all([
    sampleWaits(),
    ...Array.from({ length: width }, (_, i) => client(i)),
  ])
  await sleep(Math.max(0, start + cutoff - performance.now()))
  const elapsedMs = performance.now() - start
  const accepted = rows.filter(
    (row) => row[3] === 202 && row[4] === 'ACCEPTED',
  ).length
  const acceptedInWindow = rows.filter(
    (row) => row[2] <= cutoff && row[3] === 202 && row[4] === 'ACCEPTED',
  ).length
  const delays = rows.map((r) => Math.max(0, r[1] - r[6])).sort((a, b) => a - b)
  const outcomes = {}
  for (const [, , , status, code] of rows)
    outcomes[status + '/' + code] = (outcomes[status + '/' + code] ?? 0) + 1
  const cpuAfter = cpu()
  const processCpu = process.cpuUsage(processCpuBefore)
  return {
    rows,
    samples,
    startedAt,
    summary: {
      scheduled: total,
      offered: rows.length,
      unissued: total - rows.length,
      accepted,
      outcomes,
      elapsedMs,
      peakInFlight,
      clientDelayP95Ms: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
      maxClientBacklog: Math.max(
        0,
        ...samples.map((s) => s.clientBacklog),
        total - issued,
      ),
      acceptedInWindow,
      acceptedPerSecond: acceptedInWindow / seconds,
      sampledWaits: waits,
      cpuUsec: cpuBefore !== null && cpuAfter !== null && cpuAfter >= cpuBefore
        ? cpuAfter - cpuBefore : null,
      processCpuUsec: {
        user: processCpu.user,
        system: processCpu.system,
        total: processCpu.user + processCpu.system,
        scope: 'Node HTTP client and publisher process; excludes PostgreSQL',
      },
      ioBefore,
      ioAfter: await io(),
      maxRss: Math.max(...samples.map((x) => x.rss)),
    },
  }
}

test('T-NFR-001 signed authenticated intake through HTTP with durable SQL receipts', async (t) => {
  const smoke = process.env.BB_NFR_SMOKE === '1'
  const diagnostic = process.env.BB_NFR_FULL_DIAGNOSTIC === '1'
  assert(!(diagnostic && smoke), 'choose one campaign size')
  const warm = smoke ? 2 : 60,
    measured = smoke ? 5 : 600
  const runtimeAtStart = runtimeIdentity()
  const output = process.env.BB_NFR_OUTPUT
  assert.ok(output, 'BB_NFR_OUTPUT must point to a fresh report file')
  const { profile, cgroup, referenceSize } = hostProfile()
  if (!smoke && !diagnostic)
    assert.ok(
      referenceSize,
      'Run within the documented 4 CPU/8 GiB scope on SSD',
    )
  const owner = new pg.Pool({ user: 'bb_test_migrator' })
  const runtime = new pg.Pool({ user: 'bb_test_publisher' })
  const auth = new pg.Pool({ user: 'bb_test_intake_auth' })
  const metrics = new pg.Pool({ user: 'bb_test_admin', max: 1 })
  t.after(() =>
    Promise.all([owner.end(), runtime.end(), auth.end(), metrics.end()]),
  )
  const sqlProfile = process.env.BB_TEST_PG_PROFILE === '1'
  if (sqlProfile) await metrics.query('CREATE EXTENSION pg_stat_statements')
  const inputs = await setup(owner)
  const policy = admissionPolicy(inputs.manifest, defaultPolicy)
  const ctx = await provisionContext(owner, inputs.manifest, policy, '0')
  const settings = Object.fromEntries(
    (
      await metrics.query(
        "SELECT name,setting FROM pg_settings WHERE name IN ('fsync','synchronous_commit','full_page_writes','wal_level','server_version')",
      )
    ).rows.map((row) => [row.name, row.setting]),
  )
  for (const key of ['fsync', 'synchronous_commit', 'full_page_writes'])
    assert.equal(settings[key], 'on')
  assert.equal(settings.wal_level, 'replica')
  const store = new AdmissionStore(runtime, ctx, inputs.manifest, policy)
  const server = publisherServer(store, new ApiKeyAuth(auth), 100)
  const serverTimes = new Map()
  server.addHook('onResponse', async (req, reply) =>
    serverTimes.set(Number(req.id), reply.elapsedTime),
  )
  const origin = await server.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => server.close())
  const count = [warm, measured].reduce(
    (n, s) => n + width * Math.round((s * 1000) / periodMs),
    0,
  )
  const events = await prepare(inputs, count)
  const args = {
    events,
    tokens: inputs.tokens,
    origin,
    db: metrics,
    cgroup,
    nextOrdinal: Array.from({ length: width }, (_, i) => i),
  }
  const startedAt = new Date().toISOString()
  const loadBefore = loadavg()
  const warmup = await runPhase({ ...args, seconds: warm })
  if (sqlProfile) await metrics.query('SELECT pg_stat_statements_reset()')
  const measurement = await runPhase({
    ...args,
    seconds: measured,
  })
  for (const phase of [warmup, measurement]) {
    const durations = phase.rows
      .map((row) => serverTimes.get(row[0]))
      .filter(Number.isFinite)
      .sort((a, b) => a - b)
    phase.summary.serverSamples = durations.length
    phase.summary.serverP95Ms =
      durations[Math.ceil(durations.length * 0.95) - 1]
    for (const row of phase.rows) row[5] = serverTimes.get(row[0]) ?? null
  }
  await server.close()
  const dbIds = (
    await owner.query(
      "SELECT encode(event_id,'hex') AS id FROM publisher.queue_items WHERE context_id=$1",
      [ctx],
    )
  ).rows.map((row) => '0x' + row.id)
  const hashIds = (ids) => sha256Hex(Buffer.from(ids.sort().join('\n')))
  const storedDigest = hashIds(dbIds),
    offeredDigest = hashIds(
      [...warmup.rows, ...measurement.rows].map((row) => events[row[0]].id),
    )
  const result = measurement.summary
  const pass =
    warmup.summary.accepted === warmup.rows.length &&
    result.accepted === result.offered &&
    result.acceptedPerSecond >= 100 &&
    result.serverSamples === result.offered &&
    result.offered > 0 &&
    result.serverP95Ms <= 250 &&
    storedDigest === offeredDigest
  const raw = gzipSync(
    Buffer.from(
      JSON.stringify({
        columns: [
          'ordinal',
          'clientSentMs',
          'clientReceivedMs',
          'httpStatus',
          'outcome',
          'serverElapsedMs',
          'intendedSendMs',
        ],
        warmup: warmup.rows,
        measured: measurement.rows,
        samples: { warmup: warmup.samples, measured: measurement.samples },
      }),
    ),
  )
  writeFileSync(output + '.gz', raw, { flag: 'wx' })
  const topSql = sqlProfile
    ? (
        await metrics.query(`SELECT left(query,175) AS statement, calls,total_exec_time,total_plan_time,toplevel
    FROM pg_stat_statements WHERE userid IN ('bb_test_publisher'::regrole,'bb_test_intake_auth'::regrole)
    ORDER BY total_exec_time+total_plan_time DESC LIMIT 30`)
      ).rows
    : undefined
  const report = {
    topSql,
    test: 'T-NFR-001',
    profile: smoke ? 'SMOKE' : diagnostic ? 'FULL_DIAGNOSTIC' : 'FULL',
    hostLoadAverage: { beforeWarmup: loadBefore, afterMeasurement: loadavg() },
    startedAt,
    status: smoke || diagnostic ? 'DIAGNOSTIC' : pass ? 'PASS' : 'FAIL',
    achievedTargets: pass,
    commit: runtimeAtStart.commit,
    trackedChanges: runtimeAtStart.trackedChanges,
    runtimeAtStart,
    runtimeChangedDuringRun: changedRuntime(runtimeAtStart, runtimeIdentity()),
    host: profile,
    referenceSize,
    settings,
    producers,
    concurrentRequests: width,
    payloadBytes: 1024,
    periodMs,
    warmupSeconds: warm,
    measurementSeconds: measured,
    measurementStartedAt: measurement.startedAt,
    manifestDigest: inputs.manifest.digest,
    warmup: warmup.summary,
    measurement: result,
    storedReceiptCount: dbIds.length,
    offeredDigest,
    storedDigest,
    rawSha256: sha256Hex(raw),
  }
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  assert.deepEqual(report.runtimeChangedDuringRun, [],
    'runtime changed during measurement; raw report retained')
  assert.ok(
    smoke
      ? storedDigest === offeredDigest && result.accepted === result.offered
      : pass,
    JSON.stringify({ warmup: warmup.summary.outcomes, measured: result }),
  )
})
