import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { migrateProducer } from '../dist/index.js'
import { seedCoursework } from '../dist/coursework-seed.js'
import { openStore } from './support.mjs'

test('coursework seed uses real CRUD receipts and leaves all examples unpublished', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-coursework-seed-'))
  const path = join(dir, 'producer.sqlite')
  migrateProducer(path)
  const store = openStore(path)
  t.after(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }) })
  assert.deepEqual(seedCoursework(store), { source: 'SYNTHETIC_DRAFTS', created: 8, total: 8, published: 0 })
  const jobs = store.db.prepare('SELECT job_id,title,service_class,state,revision FROM job_drafts ORDER BY job_id').all()
  assert.equal(jobs.length, 8)
  assert.ok(jobs.every((job) => job.title.startsWith('[Демо] ') && job.state === 'DRAFT' && job.revision === 1))
  assert.deepEqual([...new Set(jobs.map((job) => job.service_class))].sort(), [1, 2, 3])
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_command_receipts').get().n, 8)
  assert.equal(store.db.prepare('SELECT count(*) n FROM outbox').get().n, 0)
  assert.equal(seedCoursework(store).created, 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_drafts').get().n, 8)
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_command_receipts').get().n, 8)
})
