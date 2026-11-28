import { z } from 'zod'
import { bytesToHex, hexToBytes, zeroHash } from 'viem'
import {
  address,
  bytes32,
  deriveLaneId,
  uint64,
  matchesProducer,
  type Bytes32,
  type Signature65,
} from '@blobbus/protocol'
import {
  checkpointFields,
  checkpointIdentity,
  signedCheckpoint,
  verifyCheckpoint,
} from '@blobbus/config/checkpoint'
import type { PublisherClient } from '@blobbus/sdk'
import { transaction } from './database.js'
import type { ProducerStore } from './store.js'
const command = z.strictObject({
  commandKey: z.uuid(),
  producer: z.string().transform(address),
  producerEpoch: z.string().transform(uint64),
  streamId: z.string().transform(bytes32),
  lastSequence: z.string().transform(uint64).optional(),
})
export class ProducerCheckpoints {
  constructor(readonly store: ProducerStore) {}
  prepare(input: unknown, now = () => BigInt(Date.now())) {
    const cmd = command.parse(input),
      { db, manifest } = this.store
    if (!manifest.authorizesLane(cmd.producer, cmd.producerEpoch, cmd.streamId))
      throw new Error('UNAUTHORIZED_PRODUCER')
    const lane = {
      appId: manifest.appId,
      producer: cmd.producer,
      producerEpoch: BigInt(cmd.producerEpoch),
      streamId: cmd.streamId,
    }
    const laneId = deriveLaneId(manifest.domain, lane)
    const request = JSON.stringify([laneId, cmd.lastSequence ?? null])
    return transaction(db, () => {
      const old = db
        .prepare(
          'SELECT request_identity,checkpoint_id FROM producer_checkpoints WHERE command_key=?',
        )
        .get(cmd.commandKey)
      if (old) {
        if (old.request_identity !== request)
          throw new Error('IDEMPOTENCY_KEY_REUSED')
        return bytes32(
          bytesToHex(z.instanceof(Uint8Array).parse(old.checkpoint_id)),
        )
      }
      const head = db
        .prepare('SELECT last_sequence FROM producer_lanes WHERE lane_id=?')
        .get(hexToBytes(laneId))
      const tip = uint64(String(head?.last_sequence ?? '0'))
      const seq = cmd.lastSequence ?? tip
      if (BigInt(seq) > BigInt(tip))
        throw new Error('CHECKPOINT_PREFIX_UNAVAILABLE')
      let lastEventId = bytes32(zeroHash)
      if (seq !== '0') {
        const event = db
          .prepare('SELECT event_id FROM outbox WHERE lane_id=? AND sequence=?')
          .get(hexToBytes(laneId), seq)
        if (!event) throw new Error('CHECKPOINT_PREFIX_UNAVAILABLE')
        lastEventId = bytes32(
          bytesToHex(z.instanceof(Uint8Array).parse(event.event_id)),
        )
      }
      const statement = checkpointFields.parse({
        protocolVersion: 1,
        chainId: String(manifest.domain.chainId),
        registry: manifest.domain.verifyingContract,
        appId: manifest.appId,
        producer: cmd.producer,
        streamId: cmd.streamId,
        producerEpoch: cmd.producerEpoch,
        lastSequence: seq,
        lastEventId,
        issuedAtMs: String(now()),
      })
      const id = checkpointIdentity(statement)
      db.prepare(
        'INSERT INTO producer_checkpoints(command_key,request_identity,checkpoint_id,statement) VALUES(?,?,?,?)',
      ).run(cmd.commandKey, request, hexToBytes(id), JSON.stringify(statement))
      return id
    })
  }
  private saved(commandKey: string) {
    const row = this.store.db
      .prepare(
        'SELECT checkpoint_id,statement,signature,relay_operation_id FROM producer_checkpoints WHERE command_key=?',
      )
      .get(z.uuid().parse(commandKey))
    if (!row) throw new Error('CHECKPOINT_NOT_FOUND')
    const cp = checkpointFields.parse(JSON.parse(String(row.statement))),
      id = checkpointIdentity(cp),
      m = this.store.manifest
    if (
      id !== bytesToHex(z.instanceof(Uint8Array).parse(row.checkpoint_id)) ||
      cp.chainId !== String(m.domain.chainId) ||
      cp.registry !== m.domain.verifyingContract ||
      cp.appId !== m.appId ||
      !m.authorizesLane(cp.producer, cp.producerEpoch, cp.streamId)
    )
      throw new Error('CHECKPOINT_CONTEXT_MISMATCH')
    return {
      cp,
      id,
      signature:
        row.signature === null
          ? null
          : bytesToHex(z.instanceof(Uint8Array).parse(row.signature)),
      operation: row.relay_operation_id,
    }
  }
  async sign(
    commandKey: string,
    producer: string,
    sign: (id: Bytes32) => Promise<Signature65>,
  ) {
    const { cp, id, signature } = this.saved(commandKey)
    if (address(producer) !== cp.producer)
      throw new Error('WRONG_CHECKPOINT_SIGNER')
    if (!signature) {
      const value = await sign(id)
      if (!(await matchesProducer(id, value, cp.producer)))
        throw new Error('INVALID_SIGNATURE')
      this.store.db
        .prepare(
          'UPDATE producer_checkpoints SET signature=? WHERE command_key=? AND signature IS NULL',
        )
        .run(hexToBytes(value), commandKey)
    }
    return this.envelope(commandKey)
  }
  async envelope(commandKey: string) {
    const { cp, id, signature } = this.saved(commandKey)
    if (!signature) throw new Error('CHECKPOINT_PENDING_SIGNATURE')
    const envelope = signedCheckpoint.parse({
      ...cp,
      signature,
      expectedCheckpointId: id,
    })
    await verifyCheckpoint(envelope, this.store.manifest)
    return envelope
  }
  async submit(commandKey: string, client: PublisherClient) {
    const receipt = await client.submitCheckpoint(
      await this.envelope(commandKey),
    )
    transaction(this.store.db, () => {
      const old = this.saved(commandKey)
      if (old.operation !== null && old.operation !== receipt.relayOperationId)
        throw new Error('CHECKPOINT_RECEIPT_MISMATCH')
      if (old.operation === null)
        this.store.db
          .prepare(
            'UPDATE producer_checkpoints SET relay_operation_id=? WHERE command_key=?',
          )
          .run(receipt.relayOperationId, commandKey)
    })
    return receipt
  }
}
