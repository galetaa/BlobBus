// Offline BB-1 conformance with deterministic, individually replayable inputs.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { bytesToHex, hexToBytes } from 'viem'
import {
  decodeCanonicalBatch,
  reencodeDecodedBatch,
  packBlob,
  unpackBlob,
  BatchStructureError,
} from '@blobbus/protocol'
import { parseExactJson, publishEventSchema } from '../dist/index.js'
import {
  campaignBudget,
  campaignInteger,
} from '../../../scripts/test/campaign-budget.mjs'
import fixture from '../../../fixtures/bb1/appendix-c.json' with { type: 'json' }

const { values } = parseArgs({
  options: {
    suite: { type: 'string' },
    seed: { type: 'string', default: 'bb-wire-v1' },
    start: { type: 'string', default: '0' },
    cases: { type: 'string' },
    'minimal-input': { type: 'boolean', default: false },
    seconds: { type: 'string' },
    output: { type: 'string' },
  },
})
assert(
  ['codec', 'api'].includes(values.suite) &&
    /^[a-z0-9-]{1,64}$/.test(values.seed) &&
    values.output,
)
if (values['minimal-input']) assert(values.cases === '1' && !values.seconds)
const start = campaignInteger(values.start, 0, Number.MAX_SAFE_INTEGER)
const root = decodeCanonicalBatch(hexToBytes(fixture.batchBytes))
const payloadBounds = [
  0, 1, 30, 31, 32, 33, 63, 64, 65, 255, 256, 257, 8191, 8192,
]
const u64 = [
  0n,
  1n,
  2n ** 32n - 1n,
  2n ** 32n,
  2n ** 53n - 1n,
  2n ** 53n,
  2n ** 53n + 1n,
  2n ** 64n - 1n,
]
const json = (data) => Buffer.from(JSON.stringify(data), 'utf8')
const sha = (bytes) => createHash('sha256').update(bytes).digest()

function codecCase(index, entropy, simplify = false) {
  const dense = !simplify && index % 101 === 0
  const count = simplify ? 1 : dense ? 232 : 1 + (entropy[6] % 5)
  const records = Array.from({ length: count }, (_, j) => {
    const size =
      dense || simplify
        ? 0
        : (index + j) % 2
          ? entropy.readUInt16BE(j) % 8193
          : payloadBounds[(index + j) % payloadBounds.length]
    return {
      ...root.records[0],
      streamId: bytesToHex(entropy),
      createdAtMs: u64[(index + j) % u64.length],
      sequence: BigInt(j + 1),
      payload: bytesToHex(Buffer.alloc(size, entropy)),
      serviceClass: 1 + (j % 3),
    }
  })
  const encoded = reencodeDecodedBatch({ ...root, records })
  const metadata = {
    appId: root.appId,
    registry: root.registry,
    chainId: root.chainId,
    byteLength: encoded.length,
    messageCount: count,
  }
  // Independent length formula includes both the array offset and aligned tails.
  const expectedLength =
    224 +
    records.reduce(
      (n, r) => n + 544 + 32 * Math.ceil((r.payload.length - 2) / 64),
      0,
    )
  assert.equal(encoded.length, expectedLength, 'independent ABI length')
  const decoded = decodeCanonicalBatch(encoded, metadata)
  assert.deepEqual(decoded.records, records, 'ABI record order and bytes')
  assert.deepEqual(
    reencodeDecodedBatch(decoded),
    encoded,
    'canonical re-encoding',
  )
  assert.throws(
    () =>
      decodeCanonicalBatch(encoded, { ...metadata, messageCount: count + 1 }),
    BatchStructureError,
    'announced count mismatch',
  )
  const blob = packBlob(encoded)
  assert.equal(blob.length, 131072)
  assert.equal(
    new DataView(blob.buffer, blob.byteOffset + 1, 4).getUint32(0),
    encoded.length,
  )
  assert.deepEqual(unpackBlob(blob), encoded, 'blob frame round trip')
  return sha(encoded)
}

function apiCase(index, entropy, simplify = false) {
  const size = simplify
    ? 0
    : index % 2
      ? entropy.readUInt16BE(0) % 8193
      : payloadBounds[index % payloadBounds.length]
  const sequence = String(
    index % 3 ? u64[index % u64.length] : entropy.readBigUInt64BE(2),
  )
  const chain = String(
    index % 2 ? (1n << 256n) - 1n : entropy.readBigUInt64BE(10) + 1n,
  )
  const dto = {
    ...fixture.event,
    sequence,
    chainId: chain,
    payload: bytesToHex(Buffer.alloc(size, entropy)),
  }
  const parse = (bytes) =>
    publishEventSchema.parse(parseExactJson(bytes, 131072))
  const input = json(dto)
  assert.deepEqual(parse(input), dto, 'wire DTO round trip')
  const knownInvalid = [
    { sequence: Number(sequence) },
    { sequence: '18446744073709551616' },
    { chainId: String(1n << 256n) },
    { sequence: '0' + sequence },
    { extra: true },
    { payload: '0xAB' },
    { registry: null },
    { appId: '0x01' },
    { payload: '0x' + '00'.repeat(8193) },
  ]
  assert.throws(
    () => parse(json({ ...dto, ...knownInvalid[index % knownInvalid.length] })),
    undefined,
    'noncanonical write DTO',
  )
  const unicode = ['задача', '計算', '🖥', 'e\u0301'][index % 4]
  const annotations = {
    label: unicode,
    data: [sequence, { lane: bytesToHex(entropy) }],
  }
  const body = json(annotations)
  assert.deepEqual(
    parseExactJson(body, body.length),
    annotations,
    'exact UTF-8 JSON',
  )
  assert.throws(
    () => parseExactJson(body, body.length - 1),
    RangeError,
    'byte limit',
  )
  return sha(input)
}

const check = values.suite === 'codec' ? codecCase : apiCase
const trace = createHash('sha256')
const report = {
  suite: values.suite,
  seed: values.seed,
  start,
  completed: 0,
  requirement: 'REQ-TEST-003',
  tests:
    values.suite === 'codec'
      ? ['T-PROTO-006', 'T-PROTO-009', 'T-PROTO-010']
      : ['T-API-005', 'T-API-006'],
  node: process.version,
  commit: execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim(),
  trackedChanges: Boolean(
    execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      encoding: 'utf8',
    }).trim(),
  ),
}
const budget = campaignBudget(values.cases, values.seconds, 10000)
while (budget.more(report.completed)) {
  const index = start + report.completed
  assert(Number.isSafeInteger(index))
  const entropy = sha(values.seed + '/' + values.suite + '/' + index)
  try {
    trace.update(check(index, entropy, values['minimal-input']))
    report.completed++
  } catch (error) {
    let reduced = false
    try {
      check(index, entropy, true)
    } catch (smaller) {
      reduced = smaller.message === error.message
    }
    report.failure = {
      index,
      seed: values.seed,
      singleEmptyRecordOrPayload: reduced,
      message: error.message,
    }
    process.exitCode = 1
    break
  }
}
Object.assign(report, {
  requested: budget.requested,
  timing: budget.timing(),
  traceSha256: trace.digest('hex'),
})
writeFileSync(values.output, JSON.stringify(report, null, 2) + '\n', {
  flag: 'wx',
})
