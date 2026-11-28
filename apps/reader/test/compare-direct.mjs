import console from 'node:console'
// Acquisition validates a private EL receipt and canonical block for each paid transaction.
// Offline verification repeats the accounting and reconciles the two occurrence sets.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'
const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
const [mode, output] = process.argv.slice(2)
assert(['capture', 'verify'].includes(mode) && output)
let report
if (mode === 'capture') {
  const root = process.env.BB_DEVNET_DIR,
    el = new URL(process.env.M0_EL)
  assert.equal(el.hostname, '127.0.0.1')
  const fallback = read(join(root, 'direct-receipt.json')),
    publisher = read(join(root, 'publisher-a2.json')),
    consumer = read(join(root, 'consumer-direct.json'))
  async function call(method, params) {
    const r = await globalThis.fetch(el, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    assert(r.ok)
    const response = await r.json()
    assert(response.result)
    return response.result
  }
  const receipts = []
  for (const txHash of [
    fallback.txHash,
    ...publisher.transactions.map((t) => '0x' + t.tx_hash),
  ]) {
    const r = await call('eth_getTransactionReceipt', [txHash])
    const block = await call('eth_getBlockByNumber', [r.blockNumber, false])
    assert.equal(block.hash, r.blockHash)
    assert(block.transactions.includes(txHash))
    const final = await call('eth_getBlockByNumber', ['finalized', false])
    assert(BigInt(final.number) >= BigInt(r.blockNumber))
    receipts.push({
      txHash,
      blockHash: r.blockHash,
      blockNumber: String(BigInt(r.blockNumber)),
      finalizedAnchor: {
        hash: final.hash,
        number: String(BigInt(final.number)),
      },
      from: r.from,
      to: r.to,
      status: r.status,
      gasUsed: String(BigInt(r.gasUsed)),
      gasPrice: String(BigInt(r.effectiveGasPrice)),
      blobGasUsed: String(BigInt(r.blobGasUsed ?? 0)),
      blobGasPrice: String(BigInt(r.blobGasPrice ?? 0)),
    })
  }
  report = { fallback, publisher, consumer, receipts }
} else report = read(output)
const { fallback, publisher, consumer, receipts } = report
const expected = read(
  new URL('../../../fixtures/gpu-acceptance/expected.json', import.meta.url),
)
assert.equal(consumer.registry.toLowerCase(), publisher.registry.toLowerCase())
assert.equal(consumer.genesis, publisher.genesis)
assert.equal(consumer.manifestDigest, publisher.applicationDigest)
assert.equal(consumer.applied, 60)
assert.equal(consumer.businessSha256, expected.businessSha256)
assert.equal(consumer.jobsCreated, expected.created)
assert.equal(consumer.jobsCompleted, expected.completed)
assert.equal(consumer.consumedUnits, expected.consumedUnits)
assert.equal(consumer.cursors.length, 6)
assert(consumer.cursors.every((c) => String(c.sequence) === '10'))
assert.equal(new Set(publisher.eventIds).size, 60)
assert.deepEqual(publisher.eventIds, fallback.events)
assert.equal(fallback.reserved_wei, '0')
assert.notEqual(fallback.payer, publisher.payer)
assert.equal(fallback.transport, 'CALLDATA')
const normal = new Map(consumer.events.map((e) => [e.event_id, e])),
  direct = new Map(consumer.directOccurrences.map((e) => [e.event_id, e]))
assert.equal(consumer.events.length, expected.uniqueEvents)
assert.equal(consumer.directOccurrences.length, expected.uniqueEvents)
assert(
  consumer.events.some((e) => e.delivery_id === consumer.recoveredAckDelivery),
)
for (const cursor of consumer.cursors) {
  const tip = normal.get(cursor.tip)
  assert(
    tip && tip.lane_id === cursor.lane_id && tip.sequence === cursor.sequence,
  )
}
assert.equal(
  new Set(consumer.cursors.map((c) => c.lane_id)).size,
  expected.laneCount,
)
for (const items of [normal, direct]) assert.equal(items.size, 60)
assert.equal(new Set(consumer.events.map((e) => e.local_commit_id)).size, 60)
assert.equal(new Set(consumer.events.map((e) => e.delivery_id)).size, 60)
for (const id of publisher.eventIds) {
  const a = normal.get(id.slice(2)),
    b = direct.get(id.slice(2))
  assert(a && b)
  assert.equal(a.transport, 'BLOB')
  assert.equal(b.transport, 'CALLDATA')
  assert.equal(a.local_commit_id, b.local_commit_id)
  assert.equal(a.delivery_id, b.delivery_id)
  assert.equal('0x' + b.tx_hash, fallback.txHash)
  assert(BigInt(a.block_number) > BigInt(b.block_number))
}
assert.equal(receipts.length, 1 + publisher.transactions.length)
const sums = { CALLDATA: 0n, BLOB: 0n }
for (const [i, r] of receipts.entries()) {
  const transport = i ? 'BLOB' : 'CALLDATA'
  const tx = consumer.publications.find((p) => '0x' + p.tx_hash === r.txHash)
  assert(tx)
  assert.equal(r.status, '0x1')
  assert.equal(r.to.toLowerCase(), consumer.registry.toLowerCase())
  assert.equal(r.from.toLowerCase(), i ? publisher.payer : fallback.payer)
  assert.equal('0x' + tx.block_hash, r.blockHash)
  assert.equal(tx.number, r.blockNumber)
  assert.equal(tx.transport, transport)
  assert.equal(
    r.txHash,
    i ? '0x' + publisher.transactions[i - 1].tx_hash : fallback.txHash,
  )
  assert.equal(
    '0x' + tx.batch_hash,
    i ? '0x' + publisher.transactions[i - 1].batch_hash : fallback.batchHash,
  )
  assert.equal(
    r.blockNumber,
    i ? publisher.transactions[i - 1].block_number : fallback.blockNumber,
  )
  assert(BigInt(r.finalizedAnchor.number) >= BigInt(r.blockNumber))
  assert.equal(BigInt(r.blobGasUsed), i ? 131072n : 0n)
  const cost =
    BigInt(r.gasUsed) * BigInt(r.gasPrice) +
    BigInt(r.blobGasUsed) * BigInt(r.blobGasPrice)
  assert.equal(
    String(cost),
    i ? publisher.transactions[i - 1].actual_wei : fallback.finalized_wei,
  )
  sums[transport] += cost
}
assert.equal(String(sums.BLOB), publisher.finalizedWei)
if (mode === 'capture')
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(
  JSON.stringify({
    events: normal.size,
    occurrences: normal.size + direct.size,
    inbox: consumer.applied,
    directWei: String(sums.CALLDATA),
    publisherWei: String(sums.BLOB),
    totalWei: String(sums.CALLDATA + sums.BLOB),
  }),
)
