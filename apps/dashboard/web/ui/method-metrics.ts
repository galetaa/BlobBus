type Phase = {
  offered: number
  uniqueFinalized: number
  applicationCensored: number
}

export type ComparablePolicy = {
  completeness: 'COMPLETE' | 'CENSORED' | 'UNRESOLVED'
  financialStatus: 'SETTLED' | 'UNRESOLVED'
  finalizedWei: string
  unmined: number
  provisional: number
  warmup: Phase
  steady: Phase
}

function hasCompleteCoverage(policy: ComparablePolicy) {
  return policy.completeness === 'COMPLETE' &&
    policy.financialStatus === 'SETTLED' &&
    policy.unmined === 0 && policy.provisional === 0 &&
    [policy.warmup, policy.steady].every((phase) =>
      phase.offered === phase.uniqueFinalized && phase.applicationCensored === 0,
    )
}

/** Costs cover the whole run, so both phases must cover the same complete input. */
export function methodComparison(method: ComparablePolicy, baseline: ComparablePolicy) {
  const baselineWei = BigInt(baseline.finalizedWei)
  const differenceWei = baselineWei - BigInt(method.finalizedWei)
  const comparable = hasCompleteCoverage(method) && hasCompleteCoverage(baseline) &&
    method.warmup.offered === baseline.warmup.offered &&
    method.steady.offered === baseline.steady.offered
  const absoluteDifference = differenceWei < 0n ? -differenceWei : differenceWei
  const absoluteHundredths = comparable && baselineWei > 0n
    ? (absoluteDifference * 10000n + baselineWei / 2n) / baselineWei
    : null
  return { comparable, differenceWei, absoluteHundredths }
}

export function formatInteger(value: number | bigint | string) {
  return BigInt(value).toLocaleString('ru-RU')
}

export function formatHundredths(value: bigint) {
  return formatInteger(value / 100n) + ',' + String(value % 100n).padStart(2, '0')
}

/** Only the bounded ratio is converted to Number; monetary values remain exact. */
export function relativeCostWidth(value: bigint, maximum: bigint) {
  return maximum > 0n ? Number(value * 10000n / maximum) / 100 : 0
}
