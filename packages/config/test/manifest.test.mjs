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
