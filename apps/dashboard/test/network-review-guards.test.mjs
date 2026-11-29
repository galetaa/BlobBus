import assert from 'node:assert/strict'
import test from 'node:test'
import { freshNetworkReview, networkSelection, networkStart } from '../web/ui/benchmark-network-api.ts'

const selection = {
  configId: 'course-el-cl', workloadId: 'signed-smoke-1', source: 'LOCAL_EL_CL',
  preset: 'blobbus_v1', budgetLimitWei: '900719925474099312345', allowSpend: true,
}
const now = Date.parse('2026-11-29T18:00:00.000Z')
const review = {
  startAllowed: true, selection, expiresAt: '2026-11-29T18:01:00.000Z',
}

test('network spending limit is an exact decimal string, never a floating-point amount', () => {
  assert.equal(networkSelection.parse(selection).budgetLimitWei, '900719925474099312345')
  for (const invalid of ['1e18', '0.5', '-1', '+1', '001', 'NaN', '9'.repeat(79), 9007199254740992]) {
    assert.equal(networkSelection.safeParse({ ...selection, budgetLimitWei: invalid }).success, false)
  }
  assert.equal(networkSelection.safeParse({ ...selection, publisherOrigin: 'https://unapproved.invalid' }).success, false)
  assert.equal(networkSelection.safeParse({ ...selection, preset: 'calldata_immediate_v1' }).success, false)
})

test('network start requires a successful, unexpired preflight for every exact selection field', () => {
  assert.equal(freshNetworkReview(selection, review, now), true)
  assert.equal(freshNetworkReview(selection, review, now + 60000), false)
  assert.equal(freshNetworkReview(selection, null, now), false)
  assert.equal(freshNetworkReview(selection, { ...review, startAllowed: false }, now), false)
  const changed = [
    { configId: 'different-stand' }, { workloadId: 'different-input' },
    { source: 'TESTNET' }, { budgetLimitWei: '900719925474099312346' }, { allowSpend: false },
  ]
  for (const patch of changed) assert.equal(freshNetworkReview({ ...selection, ...patch }, review, now), false)
})

test('network command cannot omit the reviewed identity, digest, explicit source or reason', () => {
  const request = {
    selection, reviewId: '212d6b5a-4169-430b-b61b-7ea1a56680fa',
    reviewSha256: 'a'.repeat(64), reason: 'Проверка выделенного локального стенда',
  }
  assert.equal(networkStart.safeParse(request).success, true)
  for (const key of ['reviewId', 'reviewSha256', 'selection', 'reason']) {
    const incomplete = { ...request }
    delete incomplete[key]
    assert.equal(networkStart.safeParse(incomplete).success, false)
  }
  assert.equal(networkStart.safeParse({ ...request, reason: '   ' }).success, false)
})
