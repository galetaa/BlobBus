import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { Buffer } from 'node:buffer'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { electraBlobMaterial } from '@blobbus/chain'
import { packBlob } from '@blobbus/protocol'
import { createFullBackup, verifyFullBackup, restoreFullBackup } from '../src/full-backup.ts'
import { captureFullArchive, verifyFullArchive } from '../src/full-archive.ts'
import { migrateProducer } from '../../../apps/demo-producer/src/database.ts'
import { migrateConsumer } from '../../../apps/demo-consumer/src/database.ts'
import { catalog, actor, fields } from '../../../apps/demo-producer/test/draft-support.mjs'

test('complete retained local bundle verifies every store and restores offline without source credentials', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-full-recovery-')), source = join(directory, 'live'), output = join(directory, 'backups')
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(source, { mode: 0o700 }); await mkdir(output, { mode: 0o700 })
  const key = join(directory, 'key'); await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  migrateProducer(join(source, 'producer.sqlite')); migrateConsumer(join(source, 'consumer.sqlite'))
  const producer = catalog(join(source, 'producer.sqlite'))
  const draft = producer.mutate(actor, 'CREATE', null, randomUUID(), { ...fields(), title: 'Before full backup' }).body
  producer.db.close()
  const owner = new pg.Pool({ user: 'bb_test_migrator' })
  t.after(() => owner.end())
  for (const store of ['publisher', 'reader', 'control']) await migrateStore(owner, store)
  const previous = { user: process.env.PGUSER, observation: process.env.BB_RECOVERY_OBSERVATION_FILE }
  t.after(() => { process.env.PGUSER = previous.user; if (previous.observation === undefined) delete process.env.BB_RECOVERY_OBSERVATION_FILE; else process.env.BB_RECOVERY_OBSERVATION_FILE = previous.observation })
  process.env.PGUSER = 'bb_test_migrator'; process.env.BB_RECOVERY_OBSERVATION_FILE = join(directory, 'observation.json')
  const writer = new pg.Pool({ user: 'bb_test_migrator', max: 1 }), writerPid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
  t.after(() => writer.end())
  let backupError
  const backup = createFullBackup({ profileFile: fileURLToPath(new URL('../../../infra/profiles/ci.json', import.meta.url)), sourceDirectory: source, output, keyFile: key }).catch(error => { backupError = error })
  async function awaitLock(sql, parameters) {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      if (backupError) throw backupError
      if ((await owner.query(sql, parameters)).rows[0].held) return
      await delay(5)
    }
    assert.fail('Expected real PostgreSQL writer barrier was not observed')
  }
  await awaitLock("SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.application_name='blobbus-full-backup' AND l.relation='control.login_limits'::regclass AND l.mode='ShareLock' AND l.granted) AS held", [])
  // A production write must wait while both local snapshots are captured. This
  // exercises actual PostgreSQL lock scheduling, not a mocked backup callback.
  const write = writer.query("INSERT INTO control.login_limits(subject,expires_at,attempts) VALUES($1,clock_timestamp()+interval '1 hour',1)", [randomBytes(32)])
  await awaitLock("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND relation='control.login_limits'::regclass AND mode='RowExclusiveLock' AND NOT granted) AS held", [writerPid])
  const result = await backup
  await write
  if (backupError) throw backupError
  assert.ok(result)
  assert.equal(result.objects, '0')
  const manifest = JSON.parse(await readFile(join(result.path, 'manifest.json')))
  assert.equal(manifest.writerBarrier, 'PG_SHARE_ALL_TABLES_AND_SQLITE_ONLINE_SNAPSHOTS')
  assert.deepEqual((await readdir(result.path)).sort(), ['archive', 'configuration', 'manifest.json', 'postgres', 'sqlite'])
  const observation = JSON.parse(await readFile(process.env.BB_RECOVERY_OBSERVATION_FILE))
  assert.equal(observation.observations.full.cutoff, result.cutoff)
  assert.equal(observation.observations.full.sha256, result.sha256)
  const changed = catalog(join(source, 'producer.sqlite'))
  changed.mutate(actor, 'UPDATE', draft.draftId, randomUUID(), { expectedRevision: '1', reason: 'recovery regression', changes: { title: 'After backup' } })
  changed.db.close()
  const saved = { PGHOST: process.env.PGHOST, PGUSER: process.env.PGUSER, PGDATABASE: process.env.PGDATABASE, PGPASSFILE: process.env.PGPASSFILE }
  try {
    for (const name of Object.keys(saved)) delete process.env[name]
    const verified = await verifyFullBackup(result.path, result.sha256, key)
    assert.equal(verified.cutoff, result.cutoff)
    assert.deepEqual(verified.migrationRequirements, { publisher: false, reader: false, control: false })
    const restored = await restoreFullBackup(result.path, result.sha256, key, join(directory, 'restored'))
    assert.equal(restored.state, 'STOPPED'); assert.equal(restored.networkAccess, 'DENY_ALL')
    assert.deepEqual(restored.migrationRequirements, verified.migrationRequirements)
    assert.deepEqual(JSON.parse(await readFile(join(restored.path, 'manifest.json'))).migrationRequirements, verified.migrationRequirements)
    const hba = await readFile(join(restored.path, 'postgres', 'data', 'pg_hba.conf'), 'utf8')
    assert.match(hba, /reject/); assert.doesNotMatch(hba, /trust|scram/)
    const offline = catalog(join(restored.path, 'sqlite', 'producer.sqlite'))
    assert.equal(offline.db.prepare('SELECT title FROM job_drafts WHERE draft_id=?').get(draft.draftId).title, 'Before full backup')
    offline.db.close()
    await assert.rejects(restoreFullBackup(result.path, result.sha256, key, restored.path), /RESTORE_TARGET_EXISTS/)
    await assert.rejects(verifyFullBackup(result.path, '0'.repeat(64), key), /BACKUP_MANIFEST_MISMATCH/)
    const member = join(result.path, 'sqlite', 'producer.gcm'), original = await readFile(member), tampered = Buffer.from(original)
    tampered[10] ^= 1; await writeFile(member, tampered)
    await assert.rejects(verifyFullBackup(result.path, result.sha256, key))
    assert.equal(JSON.parse(await readFile(process.env.BB_RECOVERY_OBSERVATION_FILE)).observations.full.cutoff, result.cutoff)
    await writeFile(member, original)
  } finally { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value }
  await chmod(output, 0o755)
  await assert.rejects(createFullBackup({ profileFile: fileURLToPath(new URL('../../../infra/profiles/ci.json', import.meta.url)), sourceDirectory: source, output, keyFile: key }), /UNSAFE_BACKUP_DIRECTORY/)
})

test('full raw archive verifies KZG, coverage, ciphertext and deduplicates matching references', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-full-archive-')), owner = new pg.Pool({ user: 'bb_test_migrator' })
  t.after(async () => { await owner.end(); await rm(directory, { recursive: true, force: true }) })
  await migrateStore(owner, 'publisher'); await migrateStore(owner, 'reader')
  const ctx = randomUUID(), signer = randomUUID(), batch = randomUUID(), family = randomUUID(), bytes = packBlob(Buffer.from('local KZG archive qualification')), material = electraBlobMaterial(bytes)
  await owner.query("INSERT INTO publisher.contexts VALUES($1,31337,decode(repeat('11',20),'hex'),decode(repeat('22',32),'hex'),0,1)", [ctx])
  await owner.query("INSERT INTO publisher.signer_accounts(id,chain_id,address,initial_nonce,next_nonce) VALUES($1,31337,decode(repeat('33',20),'hex'),0,0)", [signer])
  await owner.query('INSERT INTO publisher.sender_budgets(context_id,account_id,chain_id,total_wei) VALUES($1,$2,31337,1)', [ctx, signer])
  const packed = Buffer.from('local KZG archive qualification')
  await owner.query("INSERT INTO publisher.batches(id,context_id,batch_hash,batch_bytes,byte_length,message_count,transport,policy_version,decision) VALUES($1,$2,decode(repeat('00',32),'hex'),$3,$4,1,'BLOB',1,'{}')", [batch, ctx, packed, packed.length])
  await owner.query("INSERT INTO publisher.nonce_families(id,context_id,signer_account_id,account_nonce,batch_id,gas_limit,blob_versioned_hash) VALUES($1,$2,$3,0,$4,1,decode($5,'hex'))", [family, ctx, signer, batch, material.versionedHash.slice(2)])
  const client = await owner.connect(), archive = join(directory, 'archive'), key = randomBytes(32), binding = 'isolated-test'
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const identity = { genesisHash: '0x' + '44'.repeat(32), registry: '0x' + '11'.repeat(20), appId: '0x' + '22'.repeat(32) }
    const summary = await captureFullArchive(client, { publisher: [ctx], reader: [] }, identity, archive, key, binding)
    assert.equal(summary.objects, '1'); assert.equal(summary.publisherReferences, '1')
    await client.query('ROLLBACK')
    await verifyFullArchive(archive, summary, key, binding)
    const rejectedOutput = join(directory, 'wrong-inventory-digest')
    await assert.rejects(verifyFullArchive(archive, { ...summary, sha256: '0'.repeat(64) }, key, binding, rejectedOutput), /BACKUP_ARCHIVE_INVENTORY_MISMATCH/)
    await assert.rejects(readdir(rejectedOutput), { code: 'ENOENT' })
    await assert.rejects(verifyFullArchive(archive, { ...summary, objects: '2' }, key, binding), /BACKUP_ARCHIVE_COVERAGE_MISMATCH/)
    await assert.rejects(verifyFullArchive(archive, summary, randomBytes(32), binding))
    const destination = join(directory, 'raw')
    await verifyFullArchive(archive, summary, key, binding, destination)
    assert.deepEqual(await readFile(join(destination, material.versionedHash.slice(2) + '.blob')), Buffer.from(bytes))
    const ciphertext = join(archive, material.versionedHash.slice(2) + '.gcm'), original = await readFile(ciphertext)
    const damaged = Buffer.from(original); damaged[0] ^= 1; await writeFile(ciphertext, damaged)
    await assert.rejects(verifyFullArchive(archive, summary, key, binding))
    await writeFile(ciphertext, original)
    const line = JSON.parse((await readFile(join(archive, 'inventory.jsonl'), 'utf8')).trim())
    line.proof = '0x' + '00'.repeat(48)
    const forged = Buffer.from(JSON.stringify(line) + '\n'); await writeFile(join(archive, 'inventory.jsonl'), forged)
    await assert.rejects(verifyFullArchive(archive, { ...summary, sha256: createHash('sha256').update(forged).digest('hex'), bytes: String(forged.length) }, key, binding))
  } finally { await client.query('ROLLBACK').catch(() => {}); client.release() }
})
