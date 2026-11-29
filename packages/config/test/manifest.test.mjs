import { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import { verifyEnvelopes } from '@blobbus/config/node-envelopes'
import { URL } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { privateKeyToAccount } from 'viem/accounts'
import { bytesToHex, hexToBytes } from 'viem'
import {
  hashEvent,
  hashPayload,
  encodeBatch,
  decodeCanonicalBatch,
} from '@blobbus/protocol'
import {
  loadApplicationManifest,
  parseExactJson,
  sha256Hex,
  verifyEnvelope,
} from '../dist/index.js'
const root = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const raw = readFileSync(new URL('application.json', root))
const pin = readFileSync(new URL('application.sha256', root), 'utf8').trim()
const json = JSON.parse(raw)
const files = new Map(
  json.schemas.map((ref) => [
    ref.file,
    readFileSync(new URL('../schemas/' + ref.file, import.meta.url)),
  ]),
)
const envelope = JSON.parse(readFileSync(new URL('event.json', root)))
const manifest = loadApplicationManifest(raw, pin, files)
const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0'))
async function signed(updates) {
  const e = { ...envelope, ...updates }
  const digest = hashEvent(manifest.domain, {
    ...e,
    producerEpoch: BigInt(e.producerEpoch),
    sequence: BigInt(e.sequence),
    createdAtMs: BigInt(e.createdAtMs),
    payloadHash: hashPayload(hexToBytes(e.payload)),
  })
  return {
    ...e,
    signature: await signer.sign({ hash: digest }),
    expectedEventId: digest,
  }
}
test('Approved application vector round trips through wire verification and ABI', async () => {
  const result = await verifyEnvelope(envelope, manifest)
  assert(result.valid)
  assert.equal(result.event.eventId, envelope.expectedEventId)
  const batch = decodeCanonicalBatch(
    encodeBatch(result.event.context, [result.event]),
  )
  assert.equal(batch.records[0].signature, envelope.signature)
  assert.equal(batch.records[0].payload, envelope.payload)
  await assert.rejects(
    verifyEnvelope({ ...envelope, chainId: '1' }, manifest),
    /DOMAIN_MISMATCH/,
  )
  await assert.rejects(
    verifyEnvelope(
      { ...envelope, expectedEventId: envelope.schemaId },
      manifest,
    ),
    /EVENT_ID_MISMATCH/,
  )
  await assert.rejects(verifyEnvelope({ ...envelope, secret: true }, manifest))
})
test('Changed schema bytes / supplied pin / duplicate grants or event types reject at startup', () => {
  const changed = new Map(files)
  changed.set(
    json.schemas[0].file,
    Buffer.concat([files.get(json.schemas[0].file), Buffer.from('\n')]),
  )
  assert.throws(
    () => loadApplicationManifest(raw, pin, changed),
    /Schema bytes/,
  )
  assert.throws(
    () => loadApplicationManifest(raw, '0'.repeat(64), files),
    /digest/,
  )
  for (const update of [
    { schemas: [json.schemas[0], json.schemas[0]] },
    {
      allowedProducerEpochs: [
        ...json.allowedProducerEpochs,
        ...json.allowedProducerEpochs,
      ],
    },
    { extra: true },
  ]) {
    const tampered = Buffer.from(JSON.stringify({ ...json, ...update }))
    assert.throws(() =>
      loadApplicationManifest(tampered, sha256Hex(tampered), files),
    )
  }
})
test('Authentic invalid payload remains evidence, unauthorized class or epoch does not', async () => {
  const invalid = await signed({
    payload: bytesToHex(Buffer.from('{"jobId":"bad"}')),
  })
  const result = await verifyEnvelope(invalid, manifest)
  assert.equal(result.valid, false)
  assert.equal(result.reason, 'INVALID_SCHEMA')
  assert.equal(result.authenticAuthorized, true)
  const unauthorized = await verifyEnvelope(
    await signed({ producerEpoch: '1' }),
    manifest,
  )
  assert.equal(unauthorized.reason, 'UNAUTHORIZED_PRODUCER')
  assert.equal(unauthorized.authenticAuthorized, false)
  const fewer = Buffer.from(
    JSON.stringify({
      ...json,
      allowedProducerEpochs: [
        { ...json.allowedProducerEpochs[0], serviceClasses: [1] },
      ],
    }),
  )
  assert.equal(
    (
      await verifyEnvelope(
        envelope,
        loadApplicationManifest(fewer, sha256Hex(fewer), files),
      )
    ).authenticAuthorized,
    false,
  )
  const wrongSig = await verifyEnvelope(
    { ...invalid, signature: envelope.signature },
    manifest,
  )
  assert.equal(wrongSig.reason, 'INVALID_SIGNATURE')
})
test('All four demo schemas validate exact payloads, uint64 boundaries and eventType/schema binding', async () => {
  const ids = { jobId: 'job', executorId: 'gpu' }
  const samples = [
    {
      taskDigest: envelope.previousEventId,
      requestedUnits: '18446744073709551615',
    },
    { startedAtMs: '0' },
    {
      finishedAtMs: '1',
      consumedUnits: '9007199254740993',
      resultDigest: envelope.previousEventId,
    },
    { finishedAtMs: '42', errorCode: 'EXECUTION_FAILED' },
  ]
  for (let i = 0; i < samples.length; i++) {
    const type = i + 1
    for (const [valid, body] of [
      [true, { ...ids, ...samples[i] }],
      [false, { ...ids, ...samples[i], title: 'private' }],
      [false, { ...samples[i] }],
    ]) {
      const wire = await signed({
        eventType: type,
        schemaId: manifest.schemaId(type),
        payload: bytesToHex(Buffer.from(JSON.stringify(body))),
      })
      assert.equal((await verifyEnvelope(wire, manifest)).valid, valid)
    }
  }
  for (const n of ['0', '01', 1, '18446744073709551616']) {
    const payload = bytesToHex(
      Buffer.from(
        JSON.stringify({
          ...ids,
          taskDigest: envelope.previousEventId,
          requestedUnits: n,
        }),
      ),
    )
    assert.equal(
      (await verifyEnvelope(await signed({ payload }), manifest)).reason,
      'INVALID_SCHEMA',
    )
  }
})
test('Strict JSON rejects escaped duplicate keys, comments, overflows, BOM, excessive depth and bad UTF-8', () => {
  for (const value of [
    '{"x":0,"\\u0078":1}',
    '{"a":[{"k":1,"k":2}]}',
    '{"x":1,}',
    '/*c*/{}',
    '{"n":1e400}',
    '\ufeff{}',
    '['.repeat(70) + ']'.repeat(70),
  ]) {
    assert.throws(() => parseExactJson(Buffer.from(value), 8192))
  }
  assert.throws(() => parseExactJson(Buffer.from([255]), 8192))
  assert.deepEqual(parseExactJson(Buffer.from('[{"x":0},{"x":1}]'), 8192), [
    { x: 0 },
    { x: 1 },
  ])
})

test('a pinned octet-array schema validates exact raw bytes, including zeros, and enforces byte bounds', async () => {
  const { schemaIdFromExactBytes } = await import('@blobbus/protocol')
  const schema = readFileSync(
    new URL('../schemas/BenchmarkOctets.v1.json', import.meta.url),
  )
  const name = 'BenchmarkOctets.v1.json',
    schemaId = schemaIdFromExactBytes(schema)
  const app = {
    ...json,
    schemas: [
      { file: name, eventType: 1001, schemaId, sha256: sha256Hex(schema) },
    ],
  }
  const bytes = Buffer.from(JSON.stringify(app))
  const load = (doc, refs = bytes) =>
    loadApplicationManifest(refs, sha256Hex(refs), new Map([[name, doc]]))
  const m = load(schema)
  const fields = { appId: m.appId, schemaId, eventType: 1001 }
  assert(m.policy.acceptsSchema(fields, Uint8Array.of(0, 255, 0x7b)))
  assert(m.policy.acceptsSchema(fields, new Uint8Array(8192)))
  assert(!m.policy.acceptsSchema(fields, new Uint8Array(8193)))
  assert(!m.policy.acceptsSchema(fields, new Uint8Array(0)))
  assert(
    !manifest.policy.acceptsSchema(
      { ...fields, schemaId: envelope.schemaId, eventType: envelope.eventType },
      Uint8Array.of(0, 255),
    ),
  )
  const unknown = Buffer.from(
    schema.toString('utf8').replace('octet-array-v1', 'other-encoding'),
  )
  const ref = Buffer.from(
    JSON.stringify({
      ...app,
      schemas: [
        {
          file: name,
          eventType: 1001,
          schemaId: schemaIdFromExactBytes(unknown),
          sha256: sha256Hex(unknown),
        },
      ],
    }),
  )
  assert.throws(() => load(unknown, ref))
})

test('batched verification binds each digest, signature and policy result to the original position', async (t) => {
  const pool = new RecordVerificationPool(3)
  t.after(() => pool.close())
  await pool.start()
  const invalid = await signed({ payload: '0x7b7d' })
  const denied = await signed({ producerEpoch: '1' })
  const changed = { ...invalid, signature: envelope.signature }
  const inputs = Array.from(
    { length: 19 },
    (_, i) => [envelope, invalid, denied, changed][i % 4],
  )
  const direct = await Promise.all(
    inputs.map((input) => verifyEnvelope(input, manifest)),
  )
  const [parallel, overlapping] = await Promise.all([
    verifyEnvelopes(inputs, manifest, pool),
    verifyEnvelopes(inputs, manifest, pool),
  ])
  assert.deepEqual(parallel, direct)
  assert.deepEqual(overlapping, direct)
  const valid = (results) => results.filter((r) => r.valid).map((r) => r.event)
  const context = direct[0].event.context
  assert.deepEqual(
    encodeBatch(context, valid(parallel)),
    encodeBatch(context, valid(direct)),
  )
  assert.throws(
    () => encodeBatch(context, [{ ...direct[0].event, record: changed }]),
    /Verified record/,
  )
  await assert.rejects(
    verifyEnvelopes(
      [...inputs, { ...envelope, expectedEventId: envelope.schemaId }],
      manifest,
      pool,
    ),
    /EVENT_ID_MISMATCH/,
  )
  await assert.rejects(
    verifyEnvelopes([...inputs, { ...envelope, chainId: '1' }], manifest, pool),
    /DOMAIN_MISMATCH/,
  )
  await assert.rejects(
    verifyEnvelopes(inputs, manifest, { verify: async () => direct }),
    TypeError,
  )
  await assert.rejects(
    verifyEnvelopes(Array(257).fill(envelope), manifest, pool),
    /INVALID_RECORD_COUNT/,
  )
})

test('verification snapshots mutable inputs and drains earlier shards when a later record is invalid', async (t) => {
  const pool = new RecordVerificationPool(3)
  t.after(() => pool.close())
  const original = await verifyEnvelope(envelope, manifest)
  assert(original.valid)
  const context = { ...original.event.context }
  const records = Array.from({ length: 15 }, () => ({
    ...original.event.record,
  }))
  const warmup = pool.start()
  const duringStartup = RecordVerificationPool.verify(
    pool,
    context,
    records,
    manifest.policy,
  )
  records[6].producer = 'invalid'
  context.appId = envelope.schemaId
  await warmup
  const valid = (r) => r.valid && r.event.eventId === original.event.eventId
  assert((await duringStartup).every(valid))
  const check = () =>
    RecordVerificationPool.verify(pool, original.event.context, records, manifest.policy)
  await assert.rejects(check(), RangeError)
  records[6] = { ...original.event.record }
  assert((await check()).every(valid))
})

test('threadless verification and pool shutdown preserve bounded verification', async (t) => {
  const directPool = new RecordVerificationPool(0)
  t.after(() => directPool.close())
  const inputs = Array(8).fill(envelope)
  assert(
    (await verifyEnvelopes(inputs, manifest, directPool)).every((r) => r.valid),
  )
  const pool = new RecordVerificationPool(1)
  t.after(() => pool.close())
  await pool.start()
  const checks = verifyEnvelopes(Array(256).fill(envelope), manifest, pool)
  const rejected = assert.rejects(checks, /CLOSED/)
  await pool.close()
  await rejected
  await assert.rejects(
    verifyEnvelopes(inputs, manifest, pool),
    /SIGNATURE_POOL_CLOSED/,
  )
})
