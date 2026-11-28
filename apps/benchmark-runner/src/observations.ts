// Replay owns the timeline. A policy receives only the returned observations.
export function observationClock<T extends { readonly observedAtMs: number }>(
  trace: readonly T[],
) {
  let lastTime = -1
  let index = 0
  if (
    trace.some(
      (p, i) =>
        !Number.isSafeInteger(p.observedAtMs) ||
        p.observedAtMs < 0 ||
        (i > 0 && trace[i - 1]!.observedAtMs > p.observedAtMs),
    )
  )
    throw Error('INVALID_OBSERVATION_ORDER')
  return function advance(decisionTimeMs: number): readonly T[] {
    if (
      !Number.isSafeInteger(decisionTimeMs) ||
      decisionTimeMs < 0 ||
      decisionTimeMs < lastTime
    )
      throw Error('INVALID_DECISION_TIME')
    lastTime = decisionTimeMs
    const start = index
    while (index < trace.length && trace[index]!.observedAtMs <= decisionTimeMs)
      index++
    return structuredClone(trace.slice(start, index))
  }
}
