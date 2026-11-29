import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatHundredths,
  methodComparison,
  relativeCostWidth,
} from '../web/ui/method-metrics.ts'

const policy = (cost = '1000000000000000000000000') => ({
  completeness: 'COMPLETE',
  financialStatus: 'SETTLED',
  finalizedWei: cost,
  unmined: 0,
  provisional: 0,
  warmup: { offered: 10, uniqueFinalized: 10, applicationCensored: 0 },
  steady: { offered: 100, uniqueFinalized: 100, applicationCensored: 0 },
})

test('method comparison keeps wei above the Number precision limit exact and shows losses', () => {
  const gain = methodComparison(policy('750000000000000000000000'), policy())
  assert.equal(gain.differenceWei, 250000000000000000000000n)
  assert.equal(formatHundredths(gain.absoluteHundredths), '25,00')
  const loss = methodComparison(policy('1500000000000000000000000'), policy())
  assert.equal(loss.differenceWei, -500000000000000000000000n)
  assert.equal(formatHundredths(loss.absoluteHundredths), '50,00')
  assert.equal(methodComparison(policy('9007199254740993'), policy('9007199254740994')).differenceWei, 1n)
})

test('savings are unavailable when coverage, application or financial settlement is incomplete', () => {
  const cases = [
    { ...policy('1'), completeness: 'CENSORED' },
    { ...policy('1'), financialStatus: 'UNRESOLVED' },
    { ...policy('1'), unmined: 1 },
    { ...policy('1'), provisional: 1 },
    { ...policy('1'), warmup: { offered: 10, uniqueFinalized: 9, applicationCensored: 0 } },
    { ...policy('1'), steady: { offered: 100, uniqueFinalized: 100, applicationCensored: 1 } },
    { ...policy('1'), steady: { offered: 90, uniqueFinalized: 90, applicationCensored: 0 } },
  ]
  for (const incomplete of cases) {
    assert.equal(methodComparison(incomplete, policy()).absoluteHundredths, null)
    assert.equal(methodComparison(policy(), incomplete).absoluteHundredths, null)
  }
})

test('zero denominators have no savings percentage and relative bars stay bounded', () => {
  assert.equal(methodComparison(policy('0'), policy('0')).absoluteHundredths, null)
  assert.equal(methodComparison(policy('0'), policy('1')).absoluteHundredths, 10000n)
  assert.equal(formatHundredths(methodComparison(policy('2'), policy('3')).absoluteHundredths), '33,33')
  assert.equal(relativeCostWidth(9007199254740993000n, 18014398509481986000n), 50)
  assert.equal(relativeCostWidth(0n, 0n), 0)
})
