import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { bytesToHex, hexToBytes, zeroHash } from 'viem'
import fixture from '../../../fixtures/bb1/appendix-c.json' with { type: 'json' }
import * as bb from '../dist/index.js'

const { event, expected, batchBytes } = fixture
const domain = bb.domain(bb.uint256(event.chainId), bb.address(event.registry))
const fields = {
  appId: event.appId,
  producer: event.producer,
  producerEpoch: BigInt(event.producerEpoch),
  sequence: BigInt(event.sequence),
  previousEventId: event.previousEventId,
  schemaId: event.schemaId,
  streamId: event.streamId,
  eventType: event.eventType,
  createdAtMs: BigInt(event.createdAtMs),
  serviceClass: event.serviceClass,
  payloadHash: bb.hashPayload(hexToBytes(event.payload)),
}
const cp = {
  appId: fields.appId,
  streamId: fields.streamId,
  producer: fields.producer,
  producerEpoch: 0n,
  lastSequence: 1n,
  lastEventId: expected.eventId,
  issuedAtMs: 1700000001000n,
}

test('Appendix C EIP-712 digests, lane and producer recovery', async () => {
  assert.equal(fields.payloadHash, expected.payloadHash)
  assert.equal(bb.hashPayload(new Uint8Array()), expected['keccak256(empty)'])
  assert.equal(bb.hashEvent(domain, fields), expected.eventId)
  assert.equal(bb.deriveLaneId(domain, fields), expected.laneId)
  assert.equal(bb.hashCheckpoint(domain, cp), expected.checkpointId)
  assert(
    await bb.matchesProducer(expected.eventId, event.signature, event.producer),
  )
  assert(
    await bb.matchesProducer(
      expected.checkpointId,
      expected.checkpointSignature,
      event.producer,
    ),
  )
  assert.equal(
    await bb.matchesProducer(
      expected.checkpointId,
      event.signature,
      event.producer,
    ),
    false,
  )
  for (const sig of [
    event.signature.slice(0, -2),
    event.signature + '00',
    event.signature.slice(0, -2) + '01',
    '0x' + '00'.repeat(32) + event.signature.slice(66),
    event.signature.slice(0, 66) + 'ff'.repeat(32) + '1b',
  ]) {
    assert.equal(
      await bb.matchesProducer(expected.eventId, sig, event.producer),
      false,
    )
  }
  assert.notEqual(
    bb.hashEvent({ ...domain, chainId: 1n }, fields),
    expected.eventId,
  )
  assert.notEqual(
    bb.hashEvent({ ...domain, verifyingContract: event.producer }, fields),
    expected.eventId,
  )
  assert.notEqual(
    bb.hashEvent({ ...domain, chainId: 2n ** 220n }, fields),
    bb.hashEvent({ ...domain, chainId: 2n ** 220n + 1n }, fields),
  )
})

const canonical = hexToBytes(batchBytes)
const meta = {
  chainId: domain.chainId,
  registry: domain.verifyingContract,
  appId: event.appId,
  byteLength: 800,
  messageCount: 1,
}
test('Appendix C exact record, ABI bytes and 31-byte frame', () => {
  const batch = bb.decodeCanonicalBatch(canonical, meta)
  assert.equal(batch.records.length, 1)
  const record = batch.records[0]
  for (const name of [
    'producerEpoch',
    'sequence',
    'createdAtMs',
    'serviceClass',
    'streamId',
    'previousEventId',
    'schemaId',
    'eventType',
  ]) {
    assert.equal(record[name], fields[name])
  }
  assert.equal(record.producer.toLowerCase(), fields.producer)
  assert.equal(record.signature, event.signature)
  assert.equal(record.payload, event.payload)
  assert.equal(bytesToHex(bb.reencodeDecodedBatch(batch)), batchBytes)
  assert.equal(bb.hashPayload(canonical), expected.batchHash)
  const blob = bb.packBlob(canonical)
  assert.equal(
    '0x' + createHash('sha256').update(blob).digest('hex'),
    expected.blobSha256,
  )
  assert.deepEqual(bb.unpackBlob(blob), canonical)
})

test('ABI structural failures reject the entire batch; bounded semantic errors survive decode', () => {
  for (const offset of [0, 8, 63, 96, 191, 223, 255, 256, 608, 639, 670, 799]) {
    const changed = canonical.slice()
    changed[offset] ^= 0x80
    assert.throws(
      () => bb.decodeCanonicalBatch(changed),
      bb.BatchStructureError,
      String(offset),
    )
  }
  assert.throws(
    () =>
      bb.decodeCanonicalBatch(
        new Uint8Array([...canonical, ...new Uint8Array(32)]),
      ),
    bb.BatchStructureError,
  )
  for (const mismatch of [
    { chainId: 2n },
    { registry: event.producer },
    { appId: zeroHash },
    { messageCount: 2 },
    { byteLength: 799 },
  ]) {
    assert.throws(
      () => bb.decodeCanonicalBatch(canonical, { ...meta, ...mismatch }),
      bb.BatchStructureError,
    )
  }
  const batch = bb.decodeCanonicalBatch(canonical)
  const raw = {
    ...batch.records[0],
    payload: '0x' + 'cd'.repeat(8193),
    signature: '0x' + 'ab'.repeat(64),
  }
  const recovered = bb.decodeCanonicalBatch(
    bb.reencodeDecodedBatch({ ...batch, records: [raw, batch.records[0]] }),
  )
  assert.deepEqual(recovered.records, [raw, batch.records[0]])
})

test('Physical byte cap is independent of record count and payload size', () => {
  const batch = bb.decodeCanonicalBatch(canonical)
  for (const n of [0, 1, 31, 32, 33, 8192]) {
    const encoded = bb.reencodeDecodedBatch({
      ...batch,
      records: [{ ...batch.records[0], payload: '0x' + '00'.repeat(n) }],
    })
    assert.equal(encoded.length, bb.encodedBatchSize([n]))
  }
  assert.equal(bb.encodedBatchSize(Array(232).fill(0)), 126432)
  assert.equal(bb.encodedBatchSize(Array(233).fill(0)), 126976)
  assert.throws(() => bb.encodedBatchSize([8193]))
  assert.throws(() => bb.encodedBatchSize(Array(257).fill(0)))
  for (const length of [1, 27, 28, 31, 32, 126972]) {
    const data = new Uint8Array(length).fill(179)
    assert.deepEqual(bb.unpackBlob(bb.packBlob(data)), data)
  }
  for (const index of [0, 1, 32, 131071]) {
    const altered = bb.packBlob(canonical)
    altered[index] = 255
    assert.throws(() => bb.unpackBlob(altered))
  }
  for (const length of [0, 126973])
    assert.throws(() => bb.packBlob(new Uint8Array(length)))
})

test('BB-1 outbound bytes require a verified record in the same context', async () => {
  const batch = bb.decodeCanonicalBatch(canonical)
  const policy = { authorizesProducer: () => true, acceptsSchema: () => true }
  const good = await bb.verifyRecord(batch, batch.records[0], policy)
  assert(good.valid)
  assert.equal(bytesToHex(bb.encodeBatch(batch, [good.event])), batchBytes)
  assert.throws(() => bb.encodeBatch({ ...batch, chainId: 1n }, [good.event]))
  const schema = await bb.verifyRecord(batch, batch.records[0], {
    ...policy,
    acceptsSchema: () => false,
  })
  assert.equal(schema.valid, false)
  assert.equal(schema.authenticAuthorized, true)
  assert.equal(schema.eventId, good.event.eventId)
  for (const result of [
    await bb.verifyRecord(batch, batch.records[0], {
      ...policy,
      authorizesProducer: () => false,
    }),
    await bb.verifyRecord(
      batch,
      { ...batch.records[0], payload: '0x00' },
      policy,
    ),
  ])
    assert.equal(result.authenticAuthorized, false)
})

test('Decoder bounds the array and each dynamic offset/length at every high-byte position', () => {
  for (const word of [5, 6, 7, 17, 18, 19, 21]) {
    for (let byte = 0; byte < 30; byte++) {
      const changed = canonical.slice()
      changed[word * 32 + byte] = 0xff
      assert.throws(
        () => bb.decodeCanonicalBatch(changed),
        bb.BatchStructureError,
      )
    }
  }
  for (const size of [0, 32, 223, 767, 799, 126976]) {
    const truncated = new Uint8Array(size)
    truncated.set(canonical.subarray(0, size))
    assert.throws(
      () => bb.decodeCanonicalBatch(truncated),
      bb.BatchStructureError,
    )
  }
})
