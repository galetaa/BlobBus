import { setImmediate } from 'node:timers'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, chmod, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { randomBytes } from 'node:crypto'
import Fastify from 'fastify'
import { MetricsRegistry, metricDefinitions, cloudOperationClasses } from '../dist/metrics.js'
import { AlertEngine } from '../dist/alerts.js'
import { safeLog } from '../dist/logging.js'
import { ServiceTelemetry, instrumentHttp, telemetryFromEnvironment } from '../dist/telemetry.js'
import { observeRpc } from '../dist/rpc.js'
import { recordVerifiedRecovery, recoveryObservation } from '../dist/recovery.js'

test('Prometheus histograms are cumulative and database snapshots do not double count', () => {
  const registry = new MetricsRegistry('publisher', 'ci')
  for (const value of [0.005, 0.006, 0.7, 62]) registry.observe('admission_duration_seconds', value)
  const output = registry.render()
  assert.match(output, /admission_duration_seconds_bucket\{[^\n]*le="0.005"\} 1\n/)
  assert.match(output, /admission_duration_seconds_bucket\{[^\n]*le="0.01"\} 2\n/)
  assert.match(output, /admission_duration_seconds_bucket\{[^\n]*le="\+Inf"\} 4\n/)
  assert.match(output, /admission_duration_seconds_count\{[^\n]+\} 4\n/)
  const buckets = metricDefinitions.dispatch_delay_seconds.buckets.map(b => b >= 10 ? 2 : 0)
  registry.snapshotHistogram('dispatch_delay_seconds', 2, 20, buckets)
  registry.snapshotHistogram('dispatch_delay_seconds', 2, 20, buckets)
  assert.match(registry.render(), /dispatch_delay_seconds_count\{[^\n]+\} 2\n/)
  assert.throws(() => registry.snapshotHistogram('dispatch_delay_seconds', 1, 20, buckets), /INVALID_HISTOGRAM/)
})

test('closed metric labels and actual output series budget reject high cardinality', () => {
  const registry = new MetricsRegistry('reader', 'ci', 3)
  assert.throws(() => registry.increment('http_requests_total', { state: '2xx', event_id: 'secret' }), /INVALID_METRIC_LABEL/)
  assert.throws(() => registry.increment('http_requests_total', { state: 'user-controlled' }), /INVALID_METRIC_LABEL/)
  assert.throws(() => registry.set('__proto__', 1), /UNKNOWN_METRIC/)
  assert.throws(() => registry.set('queue_bytes', -1, { state: 'QUEUED' }), /INVALID_METRIC_VALUE/)
  assert.throws(() => registry.observe('admission_duration_seconds', Number.NaN), /INVALID_METRIC_VALUE/)
  assert.throws(() => registry.observe('archive_fetch_seconds', 1), /METRIC_SERIES_BUDGET/)
  registry.increment('http_requests_total', { state: '2xx' })
  registry.increment('http_requests_total', { state: '5xx' })
  assert.throws(() => registry.increment('http_requests_total', { state: '4xx' }), /METRIC_SERIES_BUDGET/)
  assert.equal(registry.seriesCount, 3)
  assert.doesNotMatch(registry.render(), /secret|user-controlled|event_id/)
})

test('cloud and draft metrics have a bounded vocabulary and never accept resource or user labels', () => {
  const registry = new MetricsRegistry('dashboard', 'ci')
  assert.doesNotMatch(registry.render(), /last_successful_commit/)
  for (const operation of cloudOperationClasses) {
    for (const state of ['2xx', '3xx', '4xx', '5xx']) registry.increment('cloud_requests_total', { operation, state })
    for (const state of ['4xx', '5xx']) registry.increment('cloud_errors_total', { operation, state })
    registry.increment('cloud_conflicts_total', { operation })
    registry.observe('cloud_request_duration_seconds', 0.1, { operation })
  }
  for (const pool_role of ['runtime', 'provision']) {
    registry.observe('cloud_pool_acquire_duration_seconds', 0.02, { pool_role })
    registry.increment('cloud_pool_acquire_failures_total', { pool_role })
    registry.set('cloud_pool_waiting', 0, { pool_role })
    registry.set('cloud_last_successful_commit_timestamp_seconds', 1, { pool_role })
  }
  for (const state of ['4xx', '5xx']) registry.increment('cloud_provisioning_failures_total', { state })
  for (const state of ['DRAFT', 'PUBLISHED']) registry.set('job_drafts', 0, { state })
  for (const operation of ['create', 'update', 'delete', 'publish'])
    registry.increment('job_draft_command_failures_total', { operation, reason_code: 'UNAVAILABLE' })
  assert(registry.seriesCount < 512)
  for (const extra of ['actor_id', 'workspace_id', 'event_id', 'payload', 'dsn'])
    assert.throws(() => registry.increment('cloud_requests_total', { operation: 'profile_read', state: '2xx', [extra]: 'PRIVATE_CANARY' }), /INVALID_METRIC_LABEL/)
  assert.throws(() => registry.increment('cloud_requests_total', { operation: 'PRIVATE_CANARY', state: '2xx' }), /INVALID_METRIC_LABEL/)
  assert.doesNotMatch(registry.render(), /PRIVATE_CANARY|actor_id|workspace_id|event_id|payload=|dsn=/)
})

test('alerts need observed new heads, preserve critical facts through failed probes, and link real runbooks', () => {
  const emitted = [], registry = new MetricsRegistry('reader', 'ci')
  const alerts = new AlertEngine(registry, alert => emitted.push(alert))
  alerts.update({ observedHead: 10n, scanHeight: 9n })
  for (let i = 0; i < 100; i++) alerts.update({ observedHead: 10n, scanHeight: 9n })
  assert.equal(emitted.length, 0)
  alerts.update({ observedHead: 11n, scanHeight: 9n })
  alerts.update({ observedHead: 12n, scanHeight: 9n })
  assert.equal(emitted.length, 0)
  alerts.update({ observedHead: 13n, scanHeight: 9n })
  assert.deepEqual(emitted.pop(), { code: 'SCAN_STALLED', severity: 'warning', runbook: 'RB-03', state: 'firing' })
  alerts.update({ observedHead: 14n, scanHeight: 14n })
  assert.equal(emitted.pop().state, 'resolved')
  alerts.update({ finalityConflict: true, conflictingLanes: 1, corruptPublications: 1, unknownOldestAgeSeconds: 121, feeQuoteAgeHeads: 3, backupConfigured: true, backupVerified: false })
  assert.equal(emitted.find(row => row.code === 'FINALITY_CONFLICT').runbook, 'RB-04')
  assert.equal(emitted.find(row => row.code === 'LANE_CONFLICT').runbook, 'RB-07')
  const length = emitted.length
  alerts.update({ dependencyAvailable: false })
  assert.equal(emitted.length, length + 1)
  assert.equal(emitted.at(-1).code, 'DEPENDENCY_UNAVAILABLE')
  assert.equal(emitted.some(row => row.code === 'FINALITY_CONFLICT' && row.state === 'resolved'), false)
  alerts.update({ dependencyAvailable: true, finalityConflict: false, conflictingLanes: 0, corruptPublications: 0, unknownOldestAgeSeconds: 120, feeQuoteAgeHeads: 2, backupVerified: true, backupAgeSeconds: 86401 })
  assert.equal(emitted.at(-1).state, 'resolved')
  assert.ok(emitted.some(row => row.code === 'BACKUP_OVERDUE' && row.severity === 'critical'))
})

test('structured logs keep bounded correlation fields and remove secrets, bodies, URLs and exceptions', () => {
  const rows = []
  safeLog('publisher', 'ci', 'warn', 'http_response', {
    request_id: 'ad5cd78e-405e-46af-b6b2-e67e1b9ce0f6', status_code: 403,
    password: 'PRIVATE_VALUE', authorization: 'Bearer PRIVATE_VALUE', url: 'postgres://PRIVATE_VALUE',
    error: new Error('PRIVATE_VALUE'), body: { secret: 'PRIVATE_VALUE' }, code: 'PRIVATE_VALUE',
    state: 'UNTRUSTED_STATE', duration_seconds: 0.25,
  }, row => rows.push(row))
  assert.doesNotMatch(rows[0], /PRIVATE_VALUE|UNTRUSTED_STATE|authorization|password|postgres|error|body/)
  const parsed = JSON.parse(rows[0])
  assert.equal(parsed.trace_id, parsed.request_id)
  assert.equal(parsed.status_code, 403)
})

test('metrics endpoint is absent without a token and rejects cookie, query and wrong-token access', async t => {
  const disabled = Fastify()
  instrumentHttp(disabled, new ServiceTelemetry('publisher', { environment: 'ci' }))
  t.after(() => disabled.close())
  assert.equal((await disabled.inject('/metrics')).statusCode, 404)
  const token = randomBytes(32).toString('hex'), app = Fastify()
  const telemetry = new ServiceTelemetry('publisher', { environment: 'ci', token })
  instrumentHttp(app, telemetry)
  app.post('/v1/events', async (_request, reply) => reply.code(202).send({ state: 'ACCEPTED' }))
  t.after(() => app.close())
  for (const headers of [{}, { cookie: 'token=' + token }, { authorization: 'Bearer wrong' }, { 'x-forwarded-for': '127.0.0.1' }]) assert.equal((await app.inject({ url: '/metrics', headers })).statusCode, 401)
  assert.equal((await app.inject({ url: '/metrics?token=' + token, headers: { authorization: 'Bearer ' + token } })).statusCode, 401)
  await app.inject({ method: 'POST', url: '/v1/events' })
  const response = await app.inject({ url: '/metrics', headers: { authorization: 'Bearer ' + token } })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.match(response.body, /blobbus_admission_total\{[^\n]*outcome="accepted"[^\n]+\} 1\n/)
  assert.doesNotMatch(response.body, new RegExp(token))
  assert.equal((response.body.match(/^blobbus_http_requests_total/gm) ?? []).length, 1)
})

test('parallel scrapes share one collection and a failed database probe returns 503', async t => {
  let calls = 0, release, failed = false
  const blocked = new Promise(resolve => { release = resolve })
  const token = randomBytes(32).toString('hex'), app = Fastify()
  const telemetry = new ServiceTelemetry('reader', { environment: 'ci', token, minCollectionIntervalMs: 0, collect: async registry => {
    calls++; await blocked
    if (failed) throw new Error('DATABASE_SECRET')
    registry.set('queue_events', 4, { state: 'QUEUED' })
    return { finalityConflict: true }
  } })
  instrumentHttp(app, telemetry); await app.ready(); t.after(() => app.close())
  const requests = Array.from({ length: 8 }, () => app.inject({ url: '/metrics', headers: { authorization: 'Bearer ' + token } }))
  await new Promise(resolve => setImmediate(resolve)); release()
  const responses = await Promise.all(requests)
  assert.equal(calls, 1); assert.ok(responses.every(response => response.statusCode === 200))
  failed = true
  const response = await app.inject({ url: '/metrics', headers: { authorization: 'Bearer ' + token } })
  assert.equal(response.statusCode, 503)
  assert.match(response.body, /collection_success\{[^\n]+\} 0\n/)
  assert.match(response.body, /reason_code="FINALITY_CONFLICT"\} 1\n/)
  assert.doesNotMatch(response.body, /DATABASE_SECRET/)
})

test('RPC observer preserves responses and errors, observes fee age, and issues no added calls', async () => {
  const telemetry = new ServiceTelemetry('publisher', { environment: 'ci' })
  const error = new Error('RPC_SECRET'), calls = []
  const responses = [{ number: '0xa', timestamp: '0x100' }, { oldestBlock: '0xa', baseFeePerBlobGas: ['0x1', '0x2'] }, '0xd', error]
  const observer = observeRpc(telemetry, async (method, params) => { calls.push([method, params]); const response = responses.shift(); if (response === error) throw error; return response })
  assert.deepEqual(await observer.rpc('eth_getBlockByNumber', ['latest', false]), { number: '0xa', timestamp: '0x100' })
  await observer.rpc('eth_feeHistory', ['0x1', '0xa', []]); await observer.rpc('eth_blockNumber', [])
  await assert.rejects(observer.rpc('eth_sendRawTransaction', ['PRIVATE_VALUE']), value => value === error)
  assert.equal(calls.length, 4)
  assert.deepEqual(observer.head(), { number: 10n, timestamp: 256n })
  assert.match(telemetry.registry.render(), /fee_quote_age_heads\{[^\n]+\} 3\n/)
  assert.match(telemetry.registry.render(), /reason_code="FEE_STALE"\} 1\n/)
  assert.doesNotMatch(telemetry.registry.render(), /RPC_SECRET|PRIVATE_VALUE/)
})

test('unusable fee-history responses cannot clear the stale-quote alert', async () => {
  const telemetry = new ServiceTelemetry('publisher', { environment: 'ci' })
  let response
  const observer = observeRpc(telemetry, async () => response)
  response = '0xd'
  await observer.rpc('eth_blockNumber', [])
  response = { oldestBlock: '0xa', baseFeePerBlobGas: ['0x1', '0x2'] }
  await observer.rpc('eth_feeHistory', ['0x1', '0xa', []])
  for (const unusable of [null, {},
    { oldestBlock: '0xc', baseFeePerBlobGas: ['0x1', '0x2'] },
    { oldestBlock: '0xd', baseFeePerBlobGas: ['0x1'] },
    { oldestBlock: '0xd', baseFeePerBlobGas: ['0x1', '0x00'] }]) {
    response = unusable
    assert.equal(await observer.rpc('eth_feeHistory', ['0x1', '0xd', []]), unusable)
    assert.match(telemetry.registry.render(), /fee_quote_age_heads\{[^\n]+\} 3\n/)
    assert.match(telemetry.registry.render(), /reason_code="FEE_STALE"\} 1\n/)
  }
  response = { oldestBlock: '0xd', baseFeePerBlobGas: ['0x1', '0x2'] }
  await observer.rpc('eth_feeHistory', ['0x1', '0xd', []])
  assert.match(telemetry.registry.render(), /fee_quote_age_heads\{[^\n]+\} 0\n/)
  assert.match(telemetry.registry.render(), /reason_code="FEE_STALE"\} 0\n/)
})

test('metrics credentials require a private owner file and refuse symlinks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-telemetry-')), file = join(directory, 'key')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const previous = { token: process.env.BB_METRICS_TOKEN_FILE, environment: process.env.BB_METRICS_ENVIRONMENT }
  t.after(() => { for (const [key, value] of [['BB_METRICS_TOKEN_FILE', previous.token], ['BB_METRICS_ENVIRONMENT', previous.environment]]) if (value === undefined) delete process.env[key]; else process.env[key] = value })
  await writeFile(file, randomBytes(32).toString('hex'), { mode: 0o600 })
  process.env.BB_METRICS_TOKEN_FILE = file; process.env.BB_METRICS_ENVIRONMENT = 'ci'
  assert.equal(telemetryFromEnvironment('reader').enabled, true)
  await chmod(file, 0o644)
  assert.throws(() => telemetryFromEnvironment('reader'), /INVALID_METRICS_CREDENTIAL_FILE/)
  await chmod(file, 0o600); await symlink(file, join(directory, 'link'))
  process.env.BB_METRICS_TOKEN_FILE = join(directory, 'link')
  assert.throws(() => telemetryFromEnvironment('reader'))
})

test('partial recovery cannot satisfy full RPO; failed and older verifications cannot refresh the cutoff', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-recovery-observation-')), file = join(directory, 'observations.json')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const previous = process.env.BB_RECOVERY_OBSERVATION_FILE
  t.after(() => { if (previous === undefined) delete process.env.BB_RECOVERY_OBSERVATION_FILE; else process.env.BB_RECOVERY_OBSERVATION_FILE = previous })
  process.env.BB_RECOVERY_OBSERVATION_FILE = file
  const registry = new MetricsRegistry('ops', 'ci'), cutoff = new Date(Date.now() - 90000000).toISOString()
  await recordVerifiedRecovery({ store: 'postgres', action: 'create', result: { cutoff, logicalSha256: 'a'.repeat(64) } })
  assert.equal(recoveryObservation(registry).backupVerified, false)
  await recordVerifiedRecovery({ store: 'full', action: 'create', result: { cutoff, sha256: 'b'.repeat(64) } })
  assert.equal(recoveryObservation(registry).backupVerified, true)
  assert.ok(recoveryObservation(registry).backupAgeSeconds > 86400)
  await assert.rejects(recordVerifiedRecovery({ store: 'full', action: 'drill', result: { cutoff: new Date().toISOString() } }), /RETAINED_FULL_BACKUP_REQUIRED/)
  await assert.rejects(recordVerifiedRecovery({ store: 'full', action: 'verify', result: { cutoff: 'invalid' } }), /INVALID_RECOVERY_OBSERVATION/)
  await recordVerifiedRecovery({ store: 'full', action: 'verify', result: { cutoff: new Date(Date.now() - 180000000).toISOString(), sha256: 'c'.repeat(64) } })
  assert.ok(recoveryObservation(registry).backupAgeSeconds < 100000)
  await writeFile(file, '{}', { mode: 0o600 })
  assert.equal(recoveryObservation(registry).backupFailed, true)
})
