// Offline REQ-TEST-003 campaign. Each case is addressable independently of run length.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'
import {
  bytesToHex,
  concatHex,
  encodeAbiParameters,
  hexToBytes,
  keccak256,
  numberToHex,
  parseAbiParameters,
  zeroHash,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import fixture from '../../../fixtures/bb1/appendix-c.json' with { type: 'json' }
import {
  decodeCanonicalBatch,
  domain,
  encodeBatch,
  packBlob,
  reencodeDecodedBatch,
  unpackBlob,
  verifyRecord,
} from '../dist/index.js'

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: 'bb1-identity-v1' },
    start: { type: 'string', default: '0' },
    cases: { type: 'string', default: '10000' },
    output: { type: 'string' },
  },
})
function integer(value, min, max) {
  const n = Number(value)
  assert(Number.isSafeInteger(n) && String(n) === value && n >= min && n <= max)
  return n
}
const start = integer(values.start, 0, 0xffffffff)
const count = integer(values.cases, 1, 100000)
assert(
  start + count - 1 <= 0xffffffff &&
    values.output &&
    /^[a-z0-9-]{1,64}$/.test(values.seed),
)
const uint64Max = (1n << 64n) - 1n
const boundaries = [
  1n,
  2n ** 32n - 1n,
  2n ** 32n,
  2n ** 53n - 1n,
  2n ** 53n,
  2n ** 53n + 1n,
  uint64Max,
]
const sizes = [0, 1, 30, 31, 32, 33, 63, 64, 65, 255, 1024, 8191, 8192]
const context = decodeCanonicalBatch(hexToBytes(fixture.batchBytes))
const signing = domain(String(context.chainId), context.registry)
const testAccounts = [1, 2, 3].map((i) =>
  privateKeyToAccount(numberToHex(i, { size: 32 })),
)
const policy = {
  authorizesProducer: (f) =>
    testAccounts.some((a) => a.address.toLowerCase() === f.producer),
  acceptsSchema: () => true,
}
const anchor = (await verifyRecord(context, context.records[0], policy)).event
assert.equal(anchor.eventId, fixture.expected.eventId)

// Independent fixed-width layout and Appendix C type/domain hashes. The oracle
// does not call the project's typed-data builder or its field descriptors.
const layout = parseAbiParameters(
  'bytes32,bytes32,bytes32,address,uint64,uint64,bytes32,bytes32,uint32,uint64,uint8,bytes32',
)
function referenceId(record) {
  const struct = encodeAbiParameters(layout, [
    fixture.expected.EVENT_TYPEHASH,
    context.appId,
    record.streamId,
    record.producer,
    record.producerEpoch,
    record.sequence,
    record.previousEventId,
    record.schemaId,
    record.eventType,
    record.createdAtMs,
    record.serviceClass,
    keccak256(record.payload),
  ])
  return keccak256(
    concatHex(['0x1901', fixture.expected.domainSeparator, keccak256(struct)]),
  )
}
assert.equal(referenceId(context.records[0]), anchor.eventId)

function example(index) {
  const entropy = createHash('sha256')
    .update(values.seed + '/' + index)
    .digest()
  const length =
    index % 2 === 0
      ? sizes[Math.floor(index / 2) % sizes.length]
      : entropy.readUInt16BE(0) % 8193
  const sequence =
    index % 3 === 0
      ? boundaries[Math.floor(index / 3) % boundaries.length]
      : entropy.readBigUInt64BE(2) || 1n
  const account = testAccounts[entropy[12] % testAccounts.length]
  return {
    account,
    position: index % 3,
    record: {
      ...context.records[0],
      producer: account.address,
      producerEpoch: entropy.readBigUInt64BE(16),
      streamId: bytesToHex(entropy),
      sequence,
      previousEventId: sequence === 1n ? zeroHash : keccak256(entropy),
      eventType: entropy.readUInt32BE(20),
      createdAtMs: boundaries[index % boundaries.length],
      serviceClass: 1 + (entropy[24] % 3),
      payload: bytesToHex(Buffer.alloc(length, entropy)),
    },
  }
}

const properties = [
  'referenceDigest',
  'changedSignedField',
  'canonicalAbi',
  'blobRoundTrip',
  'transportIdentity',
]
const changes = [
  'appId',
  'streamId',
  'producer',
  'producerEpoch',
  'sequence',
  'previousEventId',
  'schemaId',
  'eventType',
  'createdAtMs',
  'serviceClass',
  'payload',
  'chainId',
  'registry',
]
async function check(example, index, mark) {
  const { account, position, record } = example
  mark('referenceDigest')
  const id = referenceId(record)
  const raw = { ...record, signature: await account.sign({ hash: id }) }
  const result = await verifyRecord(context, raw, policy)
  assert(result.valid)
  assert.equal(result.event.eventId, id)
  mark('changedSignedField')
  const field = changes[index % changes.length]
  const otherContext = { ...context },
    other = { ...raw }
  if (field === 'chainId') otherContext.chainId++
  else if (field === 'registry') otherContext.registry = account.address
  else if (field === 'appId') otherContext.appId = keccak256(context.appId)
  else if (field === 'producer')
    other.producer =
      testAccounts[
        (testAccounts.indexOf(account) + 1) % testAccounts.length
      ].address
  else if (field === 'payload')
    other.payload = raw.payload === '0x' ? '0x00' : raw.payload.slice(0, -2)
  else if (['streamId', 'schemaId', 'previousEventId'].includes(field))
    other[field] = keccak256(raw[field])
  else if (field === 'serviceClass') other[field] = 1 + (raw[field] % 3)
  else if (typeof raw[field] === 'bigint') other[field] = raw[field] ^ 1n
  else other[field] = raw[field] === 0 ? 1 : raw[field] - 1
  const changed = await verifyRecord(otherContext, other, policy)
  assert.equal(changed.reason, 'INVALID_SIGNATURE')
  assert.notEqual(changed.eventId, id)
  mark('canonicalAbi')
  const ordered =
    position === 0
      ? [result.event]
      : position === 1
        ? [result.event, anchor]
        : [anchor, result.event]
  const at = position === 2 ? 1 : 0
  const encoded = encodeBatch(context, ordered)
  const decoded = decodeCanonicalBatch(encoded)
  assert.deepEqual(decoded.records[at], raw)
  assert.deepEqual(reencodeDecodedBatch(decoded), encoded)
  mark('blobRoundTrip')
  const recovered = unpackBlob(packBlob(encoded))
  assert.deepEqual(recovered, encoded)
  mark('transportIdentity')
  const fromBlob = decodeCanonicalBatch(recovered)
  const event = await verifyRecord(fromBlob, fromBlob.records[at], policy)
  assert(event.valid)
  assert.equal(event.event.eventId, referenceId(decoded.records[at]))
  assert.equal(event.event.eventId, id)
  return [id, keccak256(encoded)]
}

const trace = createHash('sha256')
const report = {
  requirement: 'REQ-TEST-003',
  tests: ['T-PROTO-001', 'T-PROTO-002', 'T-PROTO-004', 'T-PROTO-009'],
  seed: values.seed,
  start,
  requested: count,
  completed: 0,
  properties: Object.fromEntries(properties.map((p) => [p, 0])),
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
for (let index = start; index < start + count; index++) {
  const item = example(index)
  let property
  try {
    const hashes = await check(item, index, (name) => {
      property = name
    })
    for (const hash of hashes) trace.update(hexToBytes(hash))
    for (const name of properties) report.properties[name]++
    report.completed++
  } catch (error) {
    const failure = property
    // Preserve the exact seed/index. Independently try removing the companion
    // record and shorten the payload only when the same assertion still fails.
    for (const candidate of [
      () => ({ ...item, position: 0 }),
      () => ({ ...item, record: { ...item.record, payload: '0x' } }),
    ]) {
      const simpler = candidate()
      try {
        await check(simpler, index, (name) => {
          property = name
        })
      } catch (reduced) {
        if (property === failure && reduced.message === error.message)
          Object.assign(item, simpler)
      }
    }
    report.failure = {
      index,
      property: failure,
      position: item.position,
      record: item.record,
      changedField: changes[index % changes.length],
      message: error.message,
    }
    process.exitCode = 1
    break
  }
}
report.traceSha256 = trace.digest('hex')
writeFileSync(
  values.output,
  JSON.stringify(
    report,
    (_k, v) => (typeof v === 'bigint' ? String(v) : v),
    2,
  ) + '\n',
  { flag: 'wx' },
)
console.log(
  JSON.stringify({
    completed: report.completed,
    failure: report.failure?.property,
    traceSha256: report.traceSha256,
  }),
)
