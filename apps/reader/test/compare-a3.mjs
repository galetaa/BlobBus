// Validate the stored A3 report offline; acquisition also checks the receipts against the live EL.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'
import console from 'node:console'

const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const [mode, path, output] = process.argv.slice(2)
async function capture() {
  const first = read(join(path, 'publisher-a2.json')),
    second = read(join(path, 'second/publisher-a3.json'))
  const receipts = []
  for (const tx of [...first.transactions, ...second.transactions]) {
    const res = await globalThis.fetch(process.env.M0_EL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_getTransactionReceipt',
        params: ['0x' + tx.tx_hash],
        id: 1,
      }),
    })
    assert(res.ok)
    const { result: r } = await res.json()
    receipts.push({
      hash: r.transactionHash,
      blockHash: r.blockHash,
      blockNumber: r.blockNumber,
      from: r.from,
      to: r.to,
      type: r.type,
      status: r.status,
      gasUsed: r.gasUsed,
      effectiveGasPrice: r.effectiveGasPrice,
      blobGasUsed: r.blobGasUsed ?? null,
      blobGasPrice: r.blobGasPrice ?? null,
    })
  }
  return {
    first,
    second,
    baseline: read(join(path, 'consumer-a2.json')),
    replay: read(join(path, 'consumer-a3.json')),
    receipts,
  }
}
assert(
  ['capture', 'verify'].includes(mode),
  'Expected capture RUN_DIR OUTPUT or verify REPORT',
)
const report = mode === 'capture' ? await capture() : read(path)
const { first, second, baseline, replay, receipts } = report
const expected = read(
  new URL('../../../fixtures/gpu-acceptance/expected.json', import.meta.url),
)
assert.notEqual(first.payer, second.payer)
assert.equal(first.chainId, second.chainId)
assert.deepEqual(first.eventIds, second.eventIds)
assert.equal(new Set(first.eventIds).size, 60)
assert.equal(first.eventIds.length, 60)
for (const r of [second, baseline, replay])
  assert.deepEqual([r.registry, r.genesis], [first.registry, first.genesis])
assert.equal(second.applicationDigest, first.applicationDigest)
assert.equal(baseline.manifestDigest, first.applicationDigest)
assert.equal(replay.subscriptionId, baseline.subscriptionId)
assert.equal(replay.businessSha256, expected.businessSha256)
assert.equal(replay.businessSha256, baseline.businessSha256)
assert.deepEqual(
  [
    replay.logicalEvents,
    replay.finalizedOccurrences,
    replay.inboxRows,
    replay.durableDeliveries,
    replay.postReplayPoll,
  ],
  ['60', 120, 60, 60, 0],
)
assert.deepEqual(
  [
    baseline.applied,
    baseline.jobsCompleted,
    baseline.jobsCreated,
    baseline.consumedUnits,
  ],
  [60, 18, 6, '18'],
)
const tips = (rows) =>
  rows.map((c) => [c.tip, c.sequence]).sort(([a], [b]) => a.localeCompare(b))
assert.equal(replay.localCursors.length, 6)
assert.deepEqual(tips(baseline.cursors), tips(replay.localCursors))
assert(replay.localCursors.every((c) => c.sequence === '10'))
assert.equal(replay.occurrences.length, 120)
assert.deepEqual(
  baseline.events.map((e) => '0x' + e.event_id).sort(),
  [...first.eventIds].sort(),
)
for (const id of first.eventIds) {
  const records = replay.occurrences.filter((r) => '0x' + r.event_id === id)
  assert.equal(records.length, 2)
  const [a, b] = records
  assert.deepEqual([a.transport, b.transport], ['BLOB', 'CALLDATA'])
  assert.match(a.signature_hash, /^[0-9a-f]{64}$/)
  assert.equal(a.signature_hash, b.signature_hash)
  const source = baseline.events.find((e) => '0x' + e.event_id === id)
  assert.deepEqual(
    [a.tx_hash, a.block_hash, a.record_index],
    [source.tx_hash, source.block_hash, source.record_index],
  )
  assert(BigInt(a.block_number) < BigInt(b.block_number))
}
assert.equal(
  receipts.length,
  first.transactions.length + second.transactions.length,
)
assert.equal(new Set(receipts.map((r) => r.hash)).size, receipts.length)
for (const [p, transport, type] of [
  [first, 'BLOB', '0x3'],
  [second, 'CALLDATA', '0x2'],
]) {
  assert.equal(p.admissionCount, 60)
  let total = 0n,
    count = 0
  for (const t of p.transactions) {
    const rc = receipts.find((r) => r.hash === '0x' + t.tx_hash)
    assert.deepEqual(
      [
        t.transport,
        rc.type,
        rc.status,
        rc.to.toLowerCase(),
        rc.from.toLowerCase(),
      ],
      [transport, type, '0x1', p.registry.toLowerCase(), p.payer],
    )
    const members = replay.occurrences
      .filter((r) => r.tx_hash === t.tx_hash)
      .sort((a, b) => a.record_index - b.record_index)
    assert.equal(members.length, t.record_count)
    for (const [index, r] of members.entries()) {
      assert.deepEqual(
        [
          r.transport,
          r.payer,
          r.record_index,
          r.batch_hash,
          '0x' + r.block_hash,
          r.block_number,
        ],
        [
          transport,
          p.payer.slice(2),
          index,
          t.batch_hash,
          rc.blockHash,
          t.block_number,
        ],
      )
      assert.equal(BigInt(r.block_number), BigInt(rc.blockNumber))
    }
    if (transport === 'BLOB') {
      assert.equal(BigInt(rc.blobGasUsed), 131072n)
      assert(BigInt(rc.blobGasPrice) > 0n)
    } else assert.equal(rc.blobGasUsed, null)
    const cost =
      BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice) +
      BigInt(rc.blobGasUsed ?? 0) * BigInt(rc.blobGasPrice ?? 0)
    assert.equal(cost, BigInt(t.actual_wei))
    total += cost
    count += members.length
  }
  assert.equal(count, 60)
  assert.equal(total.toString(), p.finalizedWei)
}
if (mode === 'capture')
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(
  JSON.stringify({
    occurrences: 120,
    inbox: 60,
    payers: 2,
    blobWei: first.finalizedWei,
    calldataWei: second.finalizedWei,
    businessSha256: replay.businessSha256,
  }),
)
