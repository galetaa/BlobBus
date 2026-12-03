import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath, URL } from 'node:url'
import { Buffer } from 'node:buffer'
import { readerEvent } from '@blobbus/config/reader-view'
import { readApplication } from '@blobbus/config/files'
import { formatApiKey } from '@blobbus/config/api-key'
import { deriveLaneId, hashEvent, hashPayload } from '@blobbus/protocol'
import { ReaderEventClient } from '../dist/reader-event.js'

const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const envelope = JSON.parse(readFileSync(new URL('event.json', fixtures)))
const manifest = readApplication(
  fileURLToPath(new URL('application.json', fixtures)),
  readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(),
  fileURLToPath(new URL('../../config/schemas/', import.meta.url)),
)

test('reader event metadata binds every identity field without treating forensic validity as a digest check', async (t) => {
  const metadata = readerEvent.shape.metadata.strip().parse(envelope)
  const payloadHash = hashPayload(Buffer.from(envelope.payload.slice(2), 'hex'))
  const fields = {
    ...metadata,
    producerEpoch: BigInt(metadata.producerEpoch),
    sequence: BigInt(metadata.sequence),
    createdAtMs: BigInt(metadata.createdAtMs),
    payloadHash,
  }
  const eventId = envelope.expectedEventId
  assert.equal(hashEvent(manifest.domain, fields), eventId)
  const record = {
    eventId,
    laneId: deriveLaneId(manifest.domain, fields),
    metadata,
    payloadHash,
    verification: 'VALID',
    validationRevision: '1',
    verifierVersion: 'fixture',
    manifestVersion: manifest.manifestVersion,
    reasonCodes: [],
    occurrences: [],
    occurrencesTruncated: false,
    contentAvailable: true,
    signatureEvidence: [],
    signatureEvidenceCount: '0',
    signatureEvidenceTruncated: false,
    readyForDelivery: false,
    blockingReasons: ['NO_FINALIZED_OCCURRENCE'],
    firstSeenAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    requestId: 'fixture',
  }
  let body = record
  let requestedId = eventId
  const server = createServer((req, res) => {
    assert.equal(req.url, '/v1/events/' + requestedId)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const client = new ReaderEventClient(
    'http://127.0.0.1:' + server.address().port,
    formatApiKey(randomUUID(), randomBytes(32)),
    manifest,
  )
  const read = () => client.get(requestedId)
  assert.deepEqual(await read(), record)
  const hash = '0x' + '22'.repeat(32)
  const changedMetadata = [
    { producer: '0x' + '22'.repeat(20) },
    { producerEpoch: '1' },
    { streamId: hash },
    { sequence: '2' },
    { previousEventId: hash },
    { schemaId: hash },
    { eventType: 2 },
    { createdAtMs: '1700000000001' },
    { serviceClass: 3 },
  ]
  for (const overrides of [
    ...changedMetadata.map((change) => ({ metadata: { ...metadata, ...change } })),
    { payloadHash: hash },
    { laneId: hash },
  ]) {
    body = { ...record, ...overrides }
    await assert.rejects(read, {
      status: 503,
      code: 'READER_EVENT_MISMATCH',
    })
  }
  for (const change of [
    { appId: hash },
    { registry: '0x' + '22'.repeat(20) },
    { chainId: '1' },
  ]) {
    body = { ...record, metadata: { ...metadata, ...change } }
    await assert.rejects(read, {
      status: 503,
      code: 'READER_DOMAIN_MISMATCH',
    })
  }
  for (const verification of ['UNVERIFIED', 'CONFLICT']) {
    body = { ...record, verification }
    assert.deepEqual(await read(), body)
  }
  // A forbidden sequence is still inspectable as retained forensic metadata
  // when its declared eventId matches those exact fields and payload hash.
  requestedId = hashEvent(manifest.domain, { ...fields, sequence: 0n })
  body = {
    ...record,
    eventId: requestedId,
    metadata: { ...metadata, sequence: '0' },
    verification: 'INVALID',
    reasonCodes: ['INVALID_FIELDS'],
  }
  assert.deepEqual(await read(), body)
})

test('reader content binds retained bytes, chosen evidence, lane and signed metadata even for an invalid record', async (t) => {
  const metadata = readerEvent.shape.metadata.strip().parse(envelope)
  const bytes = Buffer.alloc(99000, 0x61),
    signature = Buffer.alloc(64, 0x0a)
  const payloadHash = hashPayload(bytes),
    signatureHash = hashPayload(signature)
  const fields = {
    ...metadata,
    producerEpoch: BigInt(metadata.producerEpoch),
    sequence: BigInt(metadata.sequence),
    createdAtMs: BigInt(metadata.createdAtMs),
    payloadHash,
  }
  const eventId = hashEvent(manifest.domain, fields)
  const record = {
    eventId,
    laneId: deriveLaneId(manifest.domain, fields),
    metadata,
    payloadHash,
    signatureHash,
    payload: '0x' + bytes.toString('hex'),
    signature: '0x' + signature.toString('hex'),
    verification: 'INVALID',
    validationRevision: '1',
    requestId: 'fixture',
  }
  let body = record,
    status = 200
  const server = createServer((req, res) => {
    assert.equal(
      req.url,
      '/v1/events/' + eventId + '/content?signatureHash=' + signatureHash,
    )
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const client = new ReaderEventClient(
    'http://127.0.0.1:' + server.address().port,
    formatApiKey(randomUUID(), randomBytes(32)),
    manifest,
  )
  const read = () => client.getContent(eventId, signatureHash)
  assert.deepEqual(await read(), record)
  const zero = '0x' + '00'.repeat(32)
  for (const overrides of [
    { laneId: zero },
    { eventId: zero },
    { metadata: { ...metadata, sequence: '4' } },
    { payload: '0x61' },
    { signatureHash: zero },
    { signature: '0x12', signatureHash: hashPayload(Buffer.from([0x12])) },
    { unexpected: true },
    { payload: '0x1' },
    { signature: '0x' + '00'.repeat(126973) },
  ]) {
    body = { ...record, ...overrides }
    await assert.rejects(read)
  }
  body = { ...record, metadata: { ...metadata, chainId: '999' } }
  await assert.rejects(read, { status: 503, code: 'READER_DOMAIN_MISMATCH' })
  body = { privateDetail: 'omitted' }
  for (const [s, code] of [
    [403, 'SCOPE_DENIED'],
    [404, 'READER_CONTENT_NOT_FOUND'],
  ]) {
    status = s
    await assert.rejects(read, { status: s, code })
  }
})

test('reader lane detail binds the portable key to the request and configured domain', async (t) => {
  const { chainId, registry, appId, producer, producerEpoch, streamId } =
    envelope
  const laneKey = {
    chainId,
    registry,
    appId,
    producer,
    producerEpoch,
    streamId,
  }
  const laneId = deriveLaneId(manifest.domain, {
    ...laneKey,
    producerEpoch: BigInt(producerEpoch),
  })
  const lane = {
    laneId,
    laneKey,
    projection: { state: 'PENDING' },
    readerHalted: false,
    conflicts: [],
    conflictsTruncated: false,
    subscriptionCursors: [],
    subscriptionCursorsTruncated: false,
    requestId: 'fixture',
  }
  let body = lane
  let expectedPath = '/v1/lanes/' + laneId
  const server = createServer((req, res) => {
    assert.equal(req.url, expectedPath)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const client = new ReaderEventClient(
    'http://127.0.0.1:' + server.address().port,
    formatApiKey(randomUUID(), randomBytes(32)),
    manifest,
  )
  assert.deepEqual(await client.getLane(laneId), lane)
  for (const key of [
    { ...laneKey, streamId: '0x' + '00'.repeat(32) },
    { ...laneKey, chainId: '1' },
  ]) {
    body = { ...lane, laneKey: key }
    await assert.rejects(() => client.getLane(laneId), {
      status: 503,
      code: 'READER_DOMAIN_MISMATCH',
    })
  }
  body = {
    ...lane,
    projection: { state: 'PENDING', finalized: { sequence: '12' } },
  }
  await assert.rejects(() => client.getLane(laneId), {
    status: 503,
    code: 'READER_LANE_MISMATCH',
  })
  expectedPath = '/v1/lanes?appId=' + manifest.appId
  const summary = {
    laneId,
    laneKey,
    projection: { state: 'PENDING' },
    readerHalted: false,
  }
  const page = {
    items: [summary],
    totalMatched: '1',
    hasMore: false,
    requestId: 'test',
    snapshot: {
      id: randomUUID(),
      createdAt: '2026-11-28T00:00:00.000Z',
      expiresAt: '2026-11-28T00:05:00.000Z',
    },
  }
  body = page
  assert.deepEqual(await client.listLanes(), page)
  body = {
    ...page,
    items: [{ ...summary, laneKey: { ...laneKey, producerEpoch: '9' } }],
  }
  await assert.rejects(() => client.listLanes(), {
    status: 503,
    code: 'READER_DOMAIN_MISMATCH',
  })
  body = { ...page, items: [{ ...summary, subscriptionCursors: [] }] }
  await assert.rejects(() => client.listLanes(), {
    status: 503,
    code: 'READER_LANE_MISMATCH',
  })
})

test('publication detail binds its KZG commitment, Registry announcement and selected log', async (t) => {
  const publicationId = randomUUID(),
    commitment = Buffer.alloc(48, 123)
  const versionedHash =
    '0x01' + createHash('sha256').update(commitment).digest('hex').slice(2)
  const expected = {
    publicationId,
    appId: manifest.appId,
    chainId: String(manifest.domain.chainId),
    registry: manifest.domain.verifyingContract,
    transport: 'BLOB',
    publisher: envelope.producer,
    transactionHash: '0x' + '1'.repeat(64),
    transactionIndex: '0',
    blockNumber: '42',
    blockHash: '0x' + '2'.repeat(64),
    logIndex: '0',
    directCall: true,
    observedAt: '2026-11-28T00:00:00.000Z',
    chainState: 'INCLUDED',
    availability: 'AVAILABLE',
    verificationPending: false,
    batchStatus: 'VALID',
    announcedVersionedHash: versionedHash,
    verifiedKzg: {
      versionedHash,
      commitment: '0x' + commitment.toString('hex'),
    },
    records: [],
    observations: [],
    observationsTruncated: false,
    requestId: 'test',
  }
  let body = expected
  const server = createServer((req, res) => {
    assert.equal(req.url, '/v1/publications/' + publicationId)
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const client = new ReaderEventClient(
    'http://127.0.0.1:' + server.address().port,
    formatApiKey(randomUUID(), randomBytes(32)),
    manifest,
  )
  const read = () => client.getPublication(publicationId)
  assert.deepEqual(await read(), expected)
  for (const change of [
    { announcedVersionedHash: expected.blockHash },
    {
      verifiedKzg: {
        ...expected.verifiedKzg,
        commitment: '0x' + '00'.repeat(48),
      },
    },
    { transport: 'CALLDATA' },
  ]) {
    body = { ...expected, ...change }
    await assert.rejects(read, {
      status: 503,
      code: 'READER_PUBLICATION_MISMATCH',
    })
  }
  body = { ...expected, publicationId: randomUUID() }
  await assert.rejects(read, { status: 503, code: 'READER_DOMAIN_MISMATCH' })
})
