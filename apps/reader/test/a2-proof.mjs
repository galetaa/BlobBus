// Offline acceptance check, using only public run artifacts and the pinned business expectation.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
const load = (path) => JSON.parse(readFileSync(path, 'utf8'))
const expected = load(
  new URL('../../../fixtures/gpu-acceptance/expected.json', import.meta.url),
)
const normalize = (rows) =>
  rows
    .map((e) => [
      e.lane_id,
      e.sequence,
      e.event_id,
      e.tx_hash,
      e.block_hash,
      e.record_index,
    ])
    .sort((a, b) => a[0].localeCompare(b[0]) || Number(a[1]) - Number(b[1]))
function validate(p, r) {
  assert.deepEqual(
    [r.genesis, r.registry, r.manifestDigest],
    [p.genesis, p.registry, p.applicationDigest],
  )
  assert.deepEqual(
    [
      r.applied,
      r.jobsCreated,
      r.jobsCompleted,
      r.consumedUnits,
      r.businessSha256,
    ],
    [60, 6, 18, '18', expected.businessSha256],
  )
  assert.equal(r.events.length, 60)
  assert.equal(new Set(r.events.map((e) => e.local_commit_id)).size, 60)
  assert.equal(new Set(r.events.map((e) => e.delivery_id)).size, 60)
  assert(r.events.some((e) => e.delivery_id === r.recoveredAckDelivery))
  assert.deepEqual(
    r.events.map((e) => '0x' + e.event_id).sort(),
    [...p.eventIds].sort(),
  )
  assert.equal(new Set(p.eventIds).size, 60)
  assert.equal(p.admissionCount, 60)
  assert.equal(r.cursors.length, 6)
  assert.equal(new Set(r.cursors.map((x) => x.lane_id)).size, 6)
  for (const l of r.cursors) {
    const events = r.events
      .filter((e) => e.lane_id === l.lane_id)
      .sort((a, b) => Number(a.sequence) - Number(b.sequence))
    assert.deepEqual(
      events.map((e) => e.sequence),
      Array.from({ length: 10 }, (_, i) => String(i + 1)),
    )
    assert.equal(l.tip, events.at(-1).event_id)
    assert.equal(l.sequence, '10')
  }
  for (const t of p.transactions) {
    const ordered = r.events
      .filter((e) => e.tx_hash === t.tx_hash)
      .sort((a, b) => a.record_index - b.record_index)
    assert.equal(ordered.length, t.record_count)
    assert(
      ordered.every(
        (e, i) =>
          e.record_index === i &&
          e.block_number === t.block_number &&
          e.transport === t.transport,
      ),
    )
    assert.equal(t.transport, 'BLOB')
  }
  if (p.relayReceipts || r.checkpoints) {
    assert.equal(p.relayReceipts.length, 6)
    assert.equal(r.checkpoints.length, 6)
    assert.equal(
      new Set(p.relayReceipts.map((c) => c.relay_operation_id)).size,
      6,
    )
    assert.equal(new Set(p.relayReceipts.map((c) => c.account_nonce)).size, 6)
    assert.equal(new Set(r.checkpoints.map((c) => c.checkpoint_id)).size, 6)
    assert.deepEqual(
      r.checkpoints.map((c) => ({
        lane_id: c.lane_id,
        sequence: c.verified_through,
        tip: c.tip,
      })),
      r.cursors,
    )
    for (const cp of r.checkpoints) {
      assert.equal(cp.evidence_state, 'SATISFIED')
      assert.equal(cp.last_sequence, '10')
      const receipt = p.relayReceipts.find(
        (x) => x.checkpoint_id === cp.checkpoint_id,
      )
      assert.equal(receipt.tx_hash, cp.tx_hash)
      assert.equal(receipt.block_number, cp.block_number)
      assert(BigInt(receipt.actual_wei) > 0n)
      assert(BigInt(r.anchor.finalized_number) >= BigInt(cp.block_number))
    }
  }
  assert.equal(
    [...p.transactions, ...(p.relayReceipts ?? [])].reduce(
      (n, t) => n + BigInt(t.actual_wei),
      0n,
    ),
    BigInt(p.finalizedWei),
  )
}
export function compareA2(p, c, repeat) {
  validate(p, c)
  assert.equal(c.publications.length, p.transactions.length)
  for (const pub of c.publications) {
    const t = p.transactions.find((t) => t.tx_hash === pub.tx_hash)
    assert.equal(pub.batch_hash, t.batch_hash)
    assert.equal(pub.blob_bytes, 131072)
    assert(BigInt(pub.number) <= BigInt(c.anchor.finalized_number))
    assert.match(pub.proof.commitment, /^0x[0-9a-f]{96}$/)
    assert.match(pub.proof.proof, /^0x[0-9a-f]{96}$/)
  }
  if (repeat) {
    validate(p, repeat)
    assert.notEqual(repeat.subscriptionId, c.subscriptionId)
    assert.deepEqual(normalize(repeat.events), normalize(c.events))
    assert.deepEqual(repeat.cursors, c.cursors)
    assert.equal(repeat.businessSha256, c.businessSha256)
  }
  return {
    events: c.events.length,
    lanes: c.cursors.length,
    units: c.consumedUnits,
    businessSha256: c.businessSha256,
    independentRepeat: Boolean(repeat),
  }
}
