import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { migrateProducer, ProducerCheckpoints } from '../../../apps/demo-producer/dist/index.js'
import { openStore, manifest, command, signer } from '../../../apps/demo-producer/test/support.mjs'
import { verifyRecoveredProducer } from '../src/recovery-producer.ts'

test('restored producer cryptography, unsigned intent, contiguous outbox and business/checkpoint bounds are independently replayed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-producer-recovery-')), path = join(directory, 'producer.sqlite')
  t.after(() => rm(directory, { recursive: true, force: true }))
  migrateProducer(path)
  const store = openStore(path)
  store.append(command, () => 1700000000000n)
  await store.signPending(command.producer, hash => signer.sign({ hash }))
  store.append({ ...command, commandKey: randomUUID(), payload: { ...command.payload, jobId: 'second' } }, () => 1700000001000n)
  const checkpoints = new ProducerCheckpoints(store), key = randomUUID()
  checkpoints.prepare({ commandKey: key, producer: command.producer, producerEpoch: command.producerEpoch, streamId: command.streamId }, () => 1700000002000n)
  await checkpoints.sign(key, command.producer, hash => signer.sign({ hash }))
  store.db.close()
  const checked = await verifyRecoveredProducer(path,manifest)
  assert.equal(checked.outbox, '2'); assert.equal(checked.signedEvents, '1'); assert.equal(checked.pendingSignature, '1')
  assert.equal(checked.businessEntities, '2'); assert.equal(checked.lanes, '1'); assert.equal(checked.signedCheckpoints, '1')
  assert.equal(checked.publisherAcceptanceReconciled, false); assert.equal(checked.networkPublicationCompletenessClaimed, false)
  // Deliberately corrupt disposable copies; runtime's immutable triggers remain
  // enabled in the source and are never removed by any recovery implementation.
  async function corrupt(name, sql) {
    const file = join(directory, name); await copyFile(path,file)
    const db = new DatabaseSync(file); db.exec(sql); db.close(); return file
  }
  await assert.rejects(verifyRecoveredProducer(await corrupt('bad-signature.sqlite', "DROP TRIGGER signature_immutable; UPDATE outbox SET signature=zeroblob(65) WHERE signature IS NOT NULL"),manifest), /PRODUCER_OUTBOX_SIGNATURE_INVALID/)
  await assert.rejects(verifyRecoveredProducer(await corrupt('bad-state.sqlite', "UPDATE business_entities SET state='FAILED'"),manifest), /PRODUCER_PROJECTION_MISMATCH/)
  await assert.rejects(verifyRecoveredProducer(await corrupt('bad-head.sqlite', "UPDATE producer_lanes SET last_sequence='3'"),manifest), /PRODUCER_PROJECTION_MISMATCH/)
  await assert.rejects(verifyRecoveredProducer(await corrupt('bad-checkpoint.sqlite', "DROP TRIGGER checkpoint_signature_immutable; UPDATE producer_checkpoints SET signature=zeroblob(65)"),manifest))
  const direct = await verifyRecoveredProducer(await corrupt('direct-family.sqlite', "UPDATE outbox SET direct_tx_family='unreconciled-family' WHERE signature IS NOT NULL"),manifest)
  assert.equal(direct.unverifiedDirectFamilies, '1')
})
