import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { createFullBackup } from '../src/full-backup.ts'
import { backupOperationCommand } from '../src/operations-backup.ts'
import { verifyRecoveredConsumer } from '../src/recovery-consumer.ts'
import { verifyRecoveredProducer } from '../src/recovery-producer.ts'
import { verifyReaderEvidence, checkpointSet } from '../src/recovery-reader-evidence.ts'
import { verifyRecoveryCanonicality } from '../src/recovery-verification.ts'
import { readRestoreReceipt } from '../src/operations-target.ts'
import { migrateProducer } from '../../../apps/demo-producer/src/database.ts'
import { migrateConsumer } from '../../../apps/demo-consumer/src/database.ts'
import { events, manifest, sub, open as openConsumer } from '../../../apps/demo-consumer/test/support.mjs'
import { recoveryPrefixFixture } from '../../../apps/reader/test/recovery-support.mjs'
import { claimHeads } from '../../../apps/reader/dist/delivery-claims.js'
import { acknowledge } from '../../../apps/reader/dist/delivery-outcomes.js'

// REQ-TEST-008, REQ-OPS-039; T-DATA-006/T-REL-008 assertions, RB-08/09. PostgreSQL and SQLite are
// real durable stores; chain observations are explicitly a deterministic fixture.
test('full restore preserves signed checkpoint bounds, GPU state and safe pending ACK; replay/tamper/finality mismatches fail closed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-prefix-recovery-')), source = join(directory, 'source'), backups = join(directory, 'backups')
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(source, { mode: 0o700 }); await mkdir(backups, { mode: 0o700 })
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), reader = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), reader.end()]))
  for (const store of ['publisher', 'reader', 'control']) await migrateStore(owner, store)
  const fixture = await recoveryPrefixFixture(owner, reader, manifest, [events[0], events[6], events[12]])
  await owner.query('INSERT INTO reader.subscriptions(id,context_id,name) VALUES($1,$2,$3)', [sub, fixture.contextId, 'Recovery exercise'])
  migrateProducer(join(source, 'producer.sqlite')); migrateConsumer(join(source, 'consumer.sqlite'))
  const consumer = openConsumer(join(source, 'consumer.sqlite'))
  for (let index = 0; index < 3; index++) {
    const [delivery] = await claimHeads(reader, fixture.contextId, sub, randomUUID(), 1)
    assert(delivery); assert.equal(await consumer.apply(delivery), 'APPLIED')
    const intent = consumer.pending(10).find(value => value.deliveryId === delivery.deliveryId)
    if (index < 2) { await acknowledge(reader, fixture.contextId, sub, delivery.deliveryId, { leaseToken: intent.leaseToken, localCommitId: intent.localCommitId }); consumer.settle(intent.id, 'ACKNOWLEDGED') }
  }
  assert.equal(consumer.db.prepare('SELECT state FROM jobs').get().state, 'COMPLETED')
  consumer.db.close()
  const root = fileURLToPath(new URL('../../../', import.meta.url)), profileFile = join(directory, 'profile.json')
  const profile = JSON.parse(await readFile(join(root, 'infra/profiles/ci.json')))
  profile.application = { manifest: join(root, 'fixtures/gpu-acceptance/application.json'), sha256: manifest.digest, schemas: join(root, 'packages/config/schemas') }
  profile.admissionPolicy = join(root, 'fixtures/gpu-v1/admission-policy.json')
  await writeFile(profileFile, JSON.stringify(profile), { mode: 0o600 })
  const key = join(directory, 'key'); await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const previousUser = process.env.PGUSER; process.env.PGUSER = 'bb_test_migrator'
  t.after(() => { if (previousUser === undefined) delete process.env.PGUSER; else process.env.PGUSER = previousUser })
  const backup = await createFullBackup({ profileFile, sourceDirectory: source, output: backups, keyFile: key })
  const actor = { userId: randomUUID(), csrfToken: randomBytes(32).toString('base64url'), role: 'owner', appIds: [manifest.appId], scopes: ['operations:read'] }
  const context = { appId: manifest.appId, origin: 'http://127.0.0.1:3000', profile: 'ci', loaded: { config: profile, directory }, manifest,
    current: async () => actor, request: async path => {
      assert.equal(path, 'deployment-context')
      return { appId: manifest.appId, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, manifestSha256: manifest.digest }
    }, command() {}, operation() {} }
  const target = join(directory, 'restored'), common = ['--bundle', backup.path, '--sha256', backup.sha256, '--key-file', key, '--target', target, '--reason', 'Isolated complete recovery exercise']
  const plan = await backupOperationCommand('backup', 'restore', [...common, '--dry-run'], context)
  assert.equal(plan.blocker, null); assert.equal(plan.details.expectedRevision, backup.sha256)
  await assert.rejects(backupOperationCommand('backup', 'restore', [...common, '--apply', '--expected-revision', '0'.repeat(64)], context), /REVISION_CONFLICT/)
  const applied = await backupOperationCommand('backup', 'restore', [...common, '--apply', '--expected-revision', backup.sha256], context)
  assert.equal(applied.status, 'SUCCEEDED'); assert.equal(applied.state, 'STOPPED'); assert.equal(applied.networkAccess, 'DENY_ALL')
  assert.deepEqual(applied.migrationRequirements, { publisher: false, reader: false, control: false }); assert.equal(applied.publisherMigrationRequired, false)
  assert.equal(applied.commandDigest, plan.commandDigest)
  const replayed = await backupOperationCommand('backup', 'restore', [...common, '--apply', '--expected-revision', backup.sha256], context)
  assert.equal(replayed.operationId, applied.operationId); assert.equal(replayed.replayed, true)
  const receipt = await readRestoreReceipt(context, target)
  await assert.rejects(backupOperationCommand('backup', 'restore', [...common.slice(0,-1), 'Another recovery purpose', '--apply', '--expected-revision', backup.sha256], context), /RESTORE_TARGET_EXISTS/)
  const receiptFile = join(target, 'operator-receipt.json'), receiptBytes = await readFile(receiptFile)
  await unlink(receiptFile)
  await assert.rejects(backupOperationCommand('backup', 'restore', [...common, '--apply', '--expected-revision', backup.sha256], context), /UNKNOWN_REQUIRES_INSPECTION/)
  await writeFile(receiptFile, receiptBytes, { mode: 0o600 })
  assert.equal((await readRestoreReceipt(context, target)).operationId, receipt.operationId)
  const checkedConsumer = await verifyRecoveredConsumer(join(target, 'sqlite', 'consumer.sqlite'), manifest, [sub])
  const checkedProducer = await verifyRecoveredProducer(join(target, 'sqlite', 'producer.sqlite'), manifest)
  assert.equal(checkedProducer.outbox, '0'); assert.equal(checkedProducer.unverifiedDirectFamilies, '0')
  t.after(() => checkedConsumer.close())
  assert.equal(checkedConsumer.result.inbox, '3'); assert.equal(checkedConsumer.result.jobs, '1')
  const scope = checkpointSet.parse({ format: 'blobbus-recovery-checkpoint-set-v1', applicationSha256: manifest.digest,
    checkpoints: [{ checkpointId: fixture.checkpointId, laneId: fixture.laneId }], subscriptions: [sub] })
  const evidenceFile = join(target, 'postgres', 'reader-evidence.jsonl')
  const evidence = await verifyReaderEvidence(evidenceFile, receipt.logicalSha256, manifest, scope, checkedConsumer)
  assert.equal(evidence.checkpoints.length, 1); assert.equal(evidence.acknowledgements.matchedReceipts, '2')
  assert.deepEqual(evidence.acknowledgements.redelivery, [{ subscriptionId: sub, laneId: fixture.laneId, fromSequence: '3', throughSequence: '3' }])
  const chain = await verifyRecoveryCanonicality(fixture.source, evidence)
  assert.equal(chain.checkpoints[0].throughSequence, '3')
  assert.equal(chain.sourceId, 'deterministic-recovery-fixture')
  const modified = globalThis.structuredClone(evidence); modified.contexts[0].finalizedHash = '0x' + 'ff'.repeat(32)
  await assert.rejects(verifyRecoveryCanonicality(fixture.source, modified), /FINALIZED_HISTORY_CONFLICT/)
  const badReceipt = { ...fixture.source, rpc: async (method, parameters) => {
    const value = await fixture.rpc(method, parameters)
    return method === 'eth_getTransactionReceipt' ? { ...value, logs: [] } : value
  } }
  await assert.rejects(verifyRecoveryCanonicality(badReceipt, evidence), /RECOVERY_CHECKPOINT_RECEIPT_MISMATCH/)
  const raw = await readFile(evidenceFile, 'utf8'), rows = raw.trimEnd().split('\n').map(line => JSON.parse(line))
  async function altered(name, mutate) {
    const changed = globalThis.structuredClone(rows.slice(0,-1)); mutate(changed)
    const bytes = changed.map(value => JSON.stringify(value) + '\n').join('')
    const path = join(directory, name)
    await writeFile(path, bytes + JSON.stringify({ type: 'END', records: changed.length, sha256: createHash('sha256').update(bytes).digest('hex') }) + '\n', { mode: 0o600 })
    return path
  }
  const missing = await altered('missing.jsonl', values => values.splice(values.findIndex(row => row.type === 'CHECKPOINT'),1))
  await assert.rejects(verifyReaderEvidence(missing, receipt.logicalSha256, manifest, scope, checkedConsumer), /RECOVERY_CHECKPOINT_MISSING/)
  const wrongCommit = await altered('commit.jsonl', values => { values.find(row => row.type === 'ACK').localCommitId = 'unknown-commit' })
  await assert.rejects(verifyReaderEvidence(wrongCommit, receipt.logicalSha256, manifest, scope, checkedConsumer), /READER_ACK_INBOX_MISMATCH/)
  const unresolved = await altered('unresolved.jsonl', values => { values.find(row => row.type === 'CHECKPOINT').projectionDirty = true })
  await assert.rejects(verifyReaderEvidence(unresolved, receipt.logicalSha256, manifest, scope, checkedConsumer), /RECOVERY_CHECKPOINT_UNRESOLVED/)
  const badSignature = await altered('signature.jsonl', values => { values.find(row => row.type === 'CHECKPOINT').signature = '0x' + '00'.repeat(65) })
  await assert.rejects(verifyReaderEvidence(badSignature, receipt.logicalSha256, manifest, scope, checkedConsumer))
  const corrupted = join(directory, 'corrupt.jsonl'); await writeFile(corrupted, raw.replace('RESTORED_READER_OBSERVATIONS', 'RESTORED_READER_OBSERVATIONx'), { mode: 0o600 })
  await assert.rejects(verifyReaderEvidence(corrupted, receipt.logicalSha256, manifest, scope, checkedConsumer))
  const sqlite = new DatabaseSync(join(source, 'consumer.sqlite'))
  sqlite.prepare("UPDATE jobs SET state='FAILED'").run(); sqlite.close()
  await assert.rejects(verifyRecoveredConsumer(join(source, 'consumer.sqlite'), manifest, [sub]), /CONSUMER_PROJECTION_MISMATCH/)
  await writeFile(join(target, 'configuration', 'admission.json'), '{}\n')
  await assert.rejects(readRestoreReceipt(context, target), /RESTORE_TARGET_CHANGED/)
  await assert.rejects(backupOperationCommand('backup', 'restore', [...common, '--apply', '--expected-revision', backup.sha256], context), /RESTORE_TARGET_CHANGED/)
})
