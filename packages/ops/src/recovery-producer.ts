import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { parseExactJson, publishEventSchema, verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { checkpointFields, checkpointIdentity, signedCheckpoint, verifyCheckpoint } from '@blobbus/config/checkpoint'
import { address, bytes32, deriveLaneId, hashPayload } from '@blobbus/protocol'
import { migrateProducer, openProducer, verifyProducer, ProducerStore } from '../../../apps/demo-producer/dist/index.js'
import { canonical } from './operations-plans.ts'
import { Failure } from './failure.ts'

const hex = (value: SQLOutputValue | undefined) => '0x' + Buffer.from(z.instanceof(Uint8Array).parse(value)).toString('hex')
function key(row: Record<string,SQLOutputValue>) {
  return canonical(Object.fromEntries(Object.entries(row).map(([name,value]) => [name,value instanceof Uint8Array ? hex(value) : value])))
}
function equalRows(actual: DatabaseSync, expected: DatabaseSync, query: string) {
  const a = actual.prepare(query).iterate(), b = expected.prepare(query).iterate()
  let count = 0
  try {
    for (;;) {
      const x = a.next(), y = b.next()
      if (x.done || y.done) { if (Boolean(x.done) !== Boolean(y.done)) throw new Failure(6, 'PRODUCER_PROJECTION_MISMATCH'); return count }
      if (key(x.value) !== key(y.value)) throw new Failure(6, 'PRODUCER_PROJECTION_MISMATCH')
      count++
    }
  } finally { a.return?.(); b.return?.() }
}

/** Replays local producer commands in an isolated SQLite database. No signer or
 * publisher is invoked; an unsigned row remains explicitly unsigned. */
export async function verifyRecoveredProducer(file: string, manifest: ApplicationManifest) {
  const temporary = await mkdtemp(join(tmpdir(), 'bb-producer-verify-'))
  let actual: DatabaseSync | undefined, replay: DatabaseSync | undefined
  try {
    await copyFile(file, join(temporary, 'producer.sqlite'))
    actual = new DatabaseSync(join(temporary, 'producer.sqlite'), { readOnly: true })
    actual.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN'); verifyProducer(actual)
    if (actual.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' || actual.prepare('PRAGMA foreign_key_check').get()) throw new Failure(6, 'SQLITE_INTEGRITY_FAILED')
    const replayFile = join(temporary, 'replayed.sqlite'); migrateProducer(replayFile); replay = openProducer(replayFile)
    const store = new ProducerStore(replay, manifest, { pendingSignatureLimit: Number.MAX_SAFE_INTEGER, requestedUnitsLimit: (1n << 64n)-1n })
    let outbox = 0, signatures = 0, pendingSignature = 0, checkpoints = 0, checkpointSignatures = 0
    const states: Record<string, number> = {}
    for (const row of actual.prepare(`SELECT o.*,l.chain_id,l.registry,l.app_id,l.producer,l.epoch,l.stream_id
      FROM outbox o JOIN producer_lanes l USING(lane_id) ORDER BY o.lane_id,o.sequence_sort`).iterate()) {
      const input = publishEventSchema.omit({ signature: true }).parse({ protocolVersion: 1, chainId: row.chain_id, registry: hex(row.registry), appId: hex(row.app_id),
        producer: hex(row.producer), producerEpoch: row.epoch, streamId: hex(row.stream_id), sequence: row.sequence, previousEventId: hex(row.previous_event_id),
        schemaId: hex(row.schema_id), eventType: row.event_type, createdAtMs: row.created_at_ms, serviceClass: row.service_class, payload: hex(row.payload), expectedEventId: hex(row.event_id) })
      if (input.chainId !== String(manifest.domain.chainId) || input.registry !== manifest.domain.verifyingContract || input.appId !== manifest.appId ||
          hashPayload(z.instanceof(Uint8Array).parse(row.payload)) !== hex(row.payload_hash)) throw new Failure(6, 'PRODUCER_OUTBOX_INVALID')
      let id
      try {
        id = store.append({ commandKey: randomUUID(), producer: input.producer, producerEpoch: input.producerEpoch, streamId: input.streamId,
          serviceClass: input.serviceClass, eventType: input.eventType, payload: parseExactJson(z.instanceof(Uint8Array).parse(row.payload),8192) }, () => BigInt(input.createdAtMs))
      } catch { throw new Failure(6, 'PRODUCER_OUTBOX_PREFIX_INVALID') }
      const laneId = deriveLaneId(manifest.domain, { appId: manifest.appId, producer: address(input.producer), producerEpoch: BigInt(input.producerEpoch), streamId: bytes32(input.streamId) })
      if (id !== input.expectedEventId || laneId !== hex(row.lane_id) || row.sequence_sort !== input.sequence.padStart(20,'0')) throw new Failure(6, 'PRODUCER_OUTBOX_PREFIX_INVALID')
      const state = z.enum(['PENDING_SIGNATURE', 'READY_TO_SEND', 'ADMITTED', 'CONFIRMED', 'ATTENTION_REQUIRED']).parse(row.state)
      if (row.signature === null) {
        if (state !== 'PENDING_SIGNATURE') throw new Failure(6, 'PRODUCER_OUTBOX_INVALID')
        pendingSignature++
      } else {
        if (state === 'PENDING_SIGNATURE' || !(await verifyEnvelope({ ...input, signature: hex(row.signature) }, manifest)).valid) throw new Failure(6, 'PRODUCER_OUTBOX_SIGNATURE_INVALID')
        signatures++
      }
      states[state] = (states[state] ?? 0) + 1; outbox++
    }
    const lanes = equalRows(actual, replay, 'SELECT * FROM producer_lanes ORDER BY lane_id')
    const business = equalRows(actual, replay, 'SELECT app_id,job_id,executor_id,lane_id,state,last_event_id FROM business_entities ORDER BY app_id,job_id')
    for (const row of actual.prepare('SELECT * FROM producer_checkpoints ORDER BY command_key').iterate()) {
      const statement = checkpointFields.parse(parseExactJson(Buffer.from(z.string().parse(row.statement)),8192)), id = checkpointIdentity(statement)
      if (id !== hex(row.checkpoint_id) || statement.chainId !== String(manifest.domain.chainId) || statement.registry !== manifest.domain.verifyingContract ||
          statement.appId !== manifest.appId || !manifest.authorizesLane(statement.producer,statement.producerEpoch,statement.streamId)) throw new Failure(6, 'PRODUCER_CHECKPOINT_INVALID')
      const laneId = deriveLaneId(manifest.domain, { appId: statement.appId, producer: statement.producer, producerEpoch: BigInt(statement.producerEpoch), streamId: statement.streamId })
      const bound = actual.prepare('SELECT event_id FROM outbox WHERE lane_id=? AND sequence=?').get(Buffer.from(laneId.slice(2),'hex'),statement.lastSequence)
      if (statement.lastSequence !== '0' && (!bound || hex(bound.event_id) !== statement.lastEventId)) throw new Failure(6, 'PRODUCER_CHECKPOINT_PREFIX_INVALID')
      if (row.signature !== null) { await verifyCheckpoint(signedCheckpoint.parse({ ...statement, signature: hex(row.signature), expectedCheckpointId: id }),manifest); checkpointSignatures++ }
      checkpoints++
    }
    const directFamilies = actual.prepare('SELECT CAST(count(DISTINCT direct_tx_family) AS TEXT) AS count FROM outbox WHERE direct_tx_family IS NOT NULL').get()!.count
    return { state: 'VERIFIED_LOCAL_HISTORY', outbox: String(outbox), signedEvents: String(signatures), pendingSignature: String(pendingSignature), states,
      lanes: String(lanes), businessEntities: String(business), businessProjectionReplayed: 'GPU_PRODUCER_V1', checkpoints: String(checkpoints), signedCheckpoints: String(checkpointSignatures),
      unsignedCheckpoints: String(checkpoints-checkpointSignatures), unverifiedDirectFamilies: String(directFamilies),
      publisherAcceptanceReconciled: false, networkPublicationCompletenessClaimed: false }
  } finally {
    if (actual?.isTransaction) actual.exec('ROLLBACK')
    actual?.close(); replay?.close(); await rm(temporary,{ recursive: true, force: true })
  }
}
