import test from 'node:test'
import assert from 'node:assert/strict'
import { paidLedger } from '../dist/accounting.js'
const id = (n) => '0x' + n.toString(16).padStart(64, '0')
const data = (n, events = [id(1)]) => ({
  txHash: id(100 + n),
  familyId: 'family-' + n,
  state: 'FINAL_SUCCESS',
  blockNumber: BigInt(n),
  transport: 'CALLDATA',
  purpose: 'DATA',
  verifiedEventIds: events,
  gasUsed: 21000n,
  effectiveGasPrice: 2n,
  blobGasUsed: 0n,
  blobGasPrice: 0n,
})
test('every paid canonical attempt is charged exactly once, including rejected content, full/partial duplicates, checkpoints and reverts', () => {
  const tx = [
    data(1),
    data(2, [id(1), id(2)]),
    data(3, [id(1)]),
    { ...data(4, []), purpose: 'CHECKPOINT' },
    { ...data(5, [id(3)]), state: 'FINAL_REVERT' },
    data(6, []),
  ]
  const r = paidLedger(tx.reverse())
  assert.equal(r.uniqueFinalized, 2)
  assert.equal(r.paidTransactions, 6)
  assert.deepEqual(r.subtotalsWei, {
    data: '126000',
    checkpoint: '42000',
    revert: '42000',
    duplicate: '42000',
  })
  assert.equal(r.partialDuplicateTransactions, 1)
  assert.equal(r.paidWithoutVerifiedEvents, 1)
  assert.equal(r.costPerUnique.numeratorWei, '252000')
})
test('unknown and orphaned hashes remain unresolved until their family settles; provisional charged separately', () => {
  const unknown = { txHash: id(33), familyId: 'family-1', state: 'UNKNOWN' },
    orphan = { ...unknown, txHash: id(34), state: 'ORPHANED' }
  const p = { ...data(3), state: 'PROVISIONAL' }
  const pending = paidLedger([unknown, orphan, p])
  assert.equal(pending.completeness, 'UNRESOLVED')
  assert.equal(pending.unresolvedFamilies, 2)
  assert.equal(pending.costPerUnique, null)
  assert.equal(pending.finalizedWei, '0')
  assert.equal(pending.provisionalWei, '42000')
  const final = paidLedger([unknown, orphan, data(1)])
  assert.equal(final.unresolvedFamilies, 0)
  assert.equal(final.orphaned, 1)
  assert.equal(final.finalizedWei, '42000')
  assert.throws(
    () => paidLedger([p, { ...data(3), txHash: id(2000) }]),
    /CONFLICTING_CANONICAL/,
  )
  assert.throws(
    () => paidLedger([data(1), { ...data(2), blockNumber: 1n }]),
    /ORDER_UNKNOWN/,
  )
  assert.throws(
    () => paidLedger([data(1), { ...data(2), familyId: 'family-1' }]),
    /CONFLICTING_FINALIZED/,
  )
})

test('payload denominators use the unique verified payload bytes including zero-sized records', () => {
  const records = [data(1), data(2, [id(1), id(2)])]
  const report = paidLedger(
    records,
    new Map([
      [id(1), 0],
      [id(2), 8192],
    ]),
  )
  assert.deepEqual(report.costPerPayloadByte, {
    numeratorWei: '84000',
    denominatorBytes: '8192',
  })
  assert.equal(
    paidLedger(records, new Map([[id(1), 0]])).costPerPayloadByte,
    null,
  )
  assert.equal(
    paidLedger([data(1)], new Map([[id(1), 0]])).costPerPayloadByte,
    null,
  )
  assert.throws(
    () => paidLedger(records, new Map([[id(1), 8193]])),
    /INVALID_VERIFIED_PAYLOAD_LENGTH/,
  )
})

test('private paid duplicate fixture reproduces the saved accounting and unique payload denominator', async () => {
  const { paidFixture } = await import('../dist/paid-fixture.js')
  const { readFileSync } = await import('node:fs'),
    { URL } = await import('node:url')
  const artifact = JSON.parse(
    readFileSync(
      new URL(
        '../../../infra/evidence/benchmark-paid-receipts.json',
        import.meta.url,
      ),
    ),
  )
  assert.deepEqual(await paidFixture(), artifact)
  assert.equal(artifact.uniquePayloadBytes, '7962')
})
