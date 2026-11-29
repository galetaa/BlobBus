// Count complete generated cases or keep exercising the suite for a monotonic
// wall-clock budget. Set up fixtures before starting the clock.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import process from 'node:process'

export function campaignInteger(value, min, max) {
  const n = Number(value)
  assert(Number.isSafeInteger(n) && String(n) === value && n >= min && n <= max)
  return n
}

export function campaignBudget(count, seconds, defaultCount) {
  assert(!(count && seconds), 'choose a count or a duration')
  const durationSeconds =
    seconds === undefined ? null : campaignInteger(seconds, 1, 86400)
  const requested =
    durationSeconds === null
      ? campaignInteger(
          count ?? String(defaultCount),
          1,
          Number.MAX_SAFE_INTEGER,
        )
      : null
  const start = performance.now()
  const startedAt = new Date().toISOString()
  const cpu = process.cpuUsage()
  return {
    requested,
    durationSeconds,
    more(completed) {
      return requested === null
        ? performance.now() - start < durationSeconds * 1000
        : completed < requested
    },
    timing() {
      return {
        durationSeconds,
        startedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: performance.now() - start,
        cpuMicros: process.cpuUsage(cpu),
      }
    },
  }
}
