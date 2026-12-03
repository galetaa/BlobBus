import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MetricsRegistry } from '@blobbus/observability/metrics'
import { ServiceTelemetry } from '@blobbus/observability/telemetry'
import { DraftPages, draftServer, migrateProducer } from '../dist/index.js'
import { collectDraftMetrics } from '../dist/draft-metrics.js'
import { actor, catalog, fields } from './draft-support.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-draft-metrics-'))
  const path = join(dir, 'producer.sqlite')
  migrateProducer(path)
  const store = catalog(path)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}
function count(text, state, expected) {
  assert.match(text, new RegExp(`^blobbus_job_drafts\\{service="demo-producer",environment="ci",state="${state}"\\} ${expected}$`, 'm'))
}

test('draft inventory metrics use committed application rows across owners and reset absent states to zero', (t) => {
  const store = fixture(t)
  const registry = new MetricsRegistry('demo-producer', 'ci')
  const collect = () => {
    collectDraftMetrics(store.producer, registry)
    return registry.render()
  }
  let text = collect()
  count(text, 'DRAFT', 0)
  count(text, 'PUBLISHED', 0)
  const other = { ...actor, id: randomUUID() }
  const first = store.mutate(actor, 'CREATE', null, randomUUID(), fields()).body.draftId
  const second = store.mutate(other, 'CREATE', null, randomUUID(), fields()).body.draftId
  text = collect()
  count(text, 'DRAFT', 2)
  count(text, 'PUBLISHED', 0)
  store.db.exec('BEGIN IMMEDIATE')
  try {
    store.db.prepare('DELETE FROM job_identity_reservations WHERE draft_id=?').run(second)
    store.db.prepare('DELETE FROM job_drafts WHERE draft_id=?').run(second)
    assert.throws(collect, /DRAFT_METRICS_UNCOMMITTED/)
    assert.equal(registry.render(), text, 'an unfinished transaction cannot overwrite the last committed sample')
  } finally {
    store.db.exec('ROLLBACK')
  }
  store.mutate(actor, 'PUBLISH', first, randomUUID(), { expectedRevision: '1', reason: 'publish metrics fixture' })
  text = collect()
  count(text, 'DRAFT', 1)
  count(text, 'PUBLISHED', 1)
  store.mutate(other, 'DELETE', second, randomUUID(), { expectedRevision: '1', reason: 'remove metrics fixture' })
  text = collect()
  count(text, 'DRAFT', 0)
  count(text, 'PUBLISHED', 1)
  const isolated = new MetricsRegistry('demo-producer', 'ci')
  collectDraftMetrics({ db: store.db, manifest: { appId: '0x' + '99'.repeat(32) } }, isolated)
  count(isolated.render(), 'DRAFT', 0)
  count(isolated.render(), 'PUBLISHED', 0)
  for (const sensitive of [actor.id, other.id, first, second, actor.appIds[0]])
    assert(!text.includes(sensitive))
})

test('draft HTTP failure metrics keep bounded operation classes and leave command outcomes and monitoring auth intact', async (t) => {
  const store = fixture(t)
  const token = randomBytes(32).toString('hex')
  const telemetry = new ServiceTelemetry('demo-producer', {
    environment: 'ci', token, logs: false, minCollectionIntervalMs: 0,
    collect: async (registry) => collectDraftMetrics(store.producer, registry),
  })
  let currentActor = actor
  // HTTP accounting is tested against the real catalog and SQLite; session
  // authorization itself has its separate PostgreSQL integration suite.
  const auth = { withActor: (_bearer, _session, callback) => callback(currentActor) }
  const api = draftServer(store, new DraftPages(store.db, randomBytes(32)), auth, telemetry)
  t.after(() => api.close())
  const command = (method, url, payload, extra = {}) => api.inject({
    method, url, ...(payload === undefined ? {} : { payload }),
    headers: { 'idempotency-key': randomUUID(), ...extra },
  })
  const input = { ...fields(), title: 'Private draft title that must never appear in metrics' }
  const created = await command('POST', '/v1/job-drafts', input)
  assert.equal(created.statusCode, 201)
  const id = created.json().draftId
  assert.equal((await command('POST', '/v1/job-drafts', input)).statusCode, 409)
  assert.equal((await command('POST', '/v1/job-drafts', { ...fields(), injected: 'not a field' })).statusCode, 422)
  assert.equal((await command('PATCH', '/v1/job-drafts/' + id, {
    expectedRevision: '2', changes: { title: 'conflicting edit' }, reason: 'stale version',
  })).statusCode, 409)
  assert.equal((await command('DELETE', '/v1/job-drafts/' + id + '?expectedRevision=2', undefined, {
    'x-operation-reason': 'stale delete',
  })).statusCode, 409)
  currentActor = { ...actor, jobGrants: [] }
  assert.equal((await command('POST', '/v1/job-drafts/' + id + '/publish', {
    expectedRevision: '1', reason: 'not granted',
  })).statusCode, 403)
  currentActor = actor
  assert.equal(store.get(actor, id).draft.revision, '1')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0)
  const published = await command('POST', '/v1/job-drafts/' + id + '/publish', {
    expectedRevision: '1', reason: 'allowed publication',
  })
  assert.equal(published.statusCode, 202)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM outbox').get().n, 1)
  assert.equal((await command('GET', '/v1/job-drafts/' + randomUUID())).statusCode, 404)
  assert.equal((await command('POST', '/unknown/' + randomUUID())).statusCode, 404)
  assert.equal((await api.inject({ url: '/metrics' })).statusCode, 401)
  const scrape = await api.inject({ url: '/metrics', headers: { authorization: 'Bearer ' + token } })
  assert.equal(scrape.statusCode, 200)
  count(scrape.body, 'DRAFT', 0)
  count(scrape.body, 'PUBLISHED', 1)
  const failures = scrape.body.split('\n').filter((line) => line.startsWith('blobbus_job_draft_command_failures_total{'))
  assert.equal(failures.length, 5)
  for (const [operation, reason] of [
    ['create', 'CONFLICT'], ['create', 'INVALID'], ['update', 'CONFLICT'],
    ['delete', 'CONFLICT'], ['publish', 'DENIED'],
  ]) assert(failures.some((line) => line.endsWith(`operation="${operation}",reason_code="${reason}"} 1`)))
  for (const sensitive of [token, actor.id, id, input.jobId, input.title, published.json().eventId])
    assert(!scrape.body.includes(sensitive))
})
