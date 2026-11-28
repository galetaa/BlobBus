import assert from 'node:assert/strict'
import test from 'node:test'
import { weightedJain } from '../dist/saturated-fairness.js'
test('Weighted Jain counts eligible unserved producers, has no value without service, and preserves exact rational shares', () => {
  assert.equal(weightedJain([]), null)
  assert.equal(weightedJain([{ bytes: 0, weight: 1 }]), null)
  assert.deepEqual(
    weightedJain([
      { bytes: 33, weight: 3 },
      { bytes: 55, weight: 5 },
    ]),
    { numerator: '1', denominator: '1' },
  )
  assert.deepEqual(
    weightedJain([
      { bytes: 32, weight: 1 },
      { bytes: 0, weight: 1 },
    ]),
    { numerator: '1', denominator: '2' },
  )
  assert.deepEqual(
    weightedJain([
      { bytes: 16, weight: 1 },
      { bytes: 16, weight: 2 },
    ]),
    { numerator: '9', denominator: '10' },
  )
  assert.throws(
    () => weightedJain([{ bytes: -1, weight: 1 }]),
    /INVALID_FAIRNESS_OBSERVATION/,
  )
  assert.throws(
    () => weightedJain([{ bytes: 1, weight: 0 }]),
    /INVALID_FAIRNESS_OBSERVATION/,
  )
})
