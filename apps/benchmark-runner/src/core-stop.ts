import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  statSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { workerState } from './core-worker.js'
import { z } from 'zod'

export const stopBoundary = z.strictObject({
  phase: z.enum(['GENERATING', 'DRAINING']),
  offered: z.number().int().nonnegative(),
  atMs: z.number().int().nonnegative(),
})
export type StopBoundary = z.infer<typeof stopBoundary>

function readOptional(path: string) {
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

const decisionName = 'finish-or-stop'
export function stopPending(dir: string) {
  const path = join(dir, decisionName)
  if (!statSync(path, { throwIfNoEntry: false })) return false
  const value = readFileSync(path, 'utf8')
  if (value === 'FINISH\n') return false
  if (value === 'STOP\n') return true
  throw Error('INVALID_RUN_CONTROL')
}
export function syncDirectory(dir: string) {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
// The first of the stop command and normal completion decides the outcome.
// Publish complete bytes atomically and sync even when another caller won.
export function decideTerminal(dir: string, choice: 'STOP' | 'FINISH') {
  const pending = join(dir, '.control-' + randomUUID())
  writeFileSync(pending, choice + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
  try {
    try {
      linkSync(pending, join(dir, decisionName))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  } finally {
    unlinkSync(pending)
  }
  syncDirectory(dir)
  return stopPending(dir)
}
const natural = z.number().int().nonnegative()
const snapshot = z.object({
  startedAt: z.iso.datetime(),
  sampledAt: z.iso.datetime(),
  elapsedMs: natural,
  phase: z.enum(['GENERATING', 'DRAINING', 'RECONCILING', 'WRITING']),
  modelTimeMs: natural,
  offered: natural,
  plannedOffers: natural.nullable(),
  policies: z
    .array(
      z.object({
        journal: z.string().regex(/^[a-z0-9_.-]{1,100}$/),
        accepted: natural,
        refusalAttempts: natural,
        applied: natural,
        unmined: natural,
        provisional: natural,
      }).and(z.union([
        z.object({ dispatched: natural, included: natural, finalized: natural }),
        z.object({ requests: natural, uniqueOffered: natural, diagnosticApplied: natural }),
      ])),
    )
    .max(100),
})
const terminalResult = z.object({
  status: z.enum(['COMPLETED', 'STOPPED']),
  results: z
    .array(
      z.object({
        completeness: z.enum(['COMPLETE', 'CENSORED', 'UNRESOLVED']),
      }),
    )
    .min(1),
})
function terminal(dir: string) {
  const bytes = readOptional(join(dir, 'result.json'))
  if (bytes !== null) {
    const r = terminalResult.parse(JSON.parse(bytes))
    const states = r.results.map((p) => p.completeness)
    const completeness = states.includes('UNRESOLVED')
      ? 'UNRESOLVED'
      : states.includes('CENSORED')
        ? 'CENSORED'
        : 'COMPLETE'
    return { status: r.status, completeness }
  }
  if (readOptional(join(dir, 'failure.json')) !== null)
    return { status: 'FAILED' as const }
}
function manifest(dir: string) {
  return z
    .object({
      controlVersion: z.literal(1).optional(),
      source: z.literal('SIMULATED_EXOGENOUS'),
    })
    .parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')))
}
function lastState(dir: string) {
  const ended = terminal(dir)
  if (ended) return ended
  const worker = workerState(dir)
  if (worker === 'EXITED') {
    const ended = terminal(dir)
    if (ended) return ended
    const saved = readOptional(join(dir, 'checkpoint.json'))
    if (saved !== null) {
      const checkpoint = z.object({ version: z.literal('bb1-group-checkpoint-v1'), generation: z.uuid(),
        workerSha256: z.string(), offered: natural, pauseRequested: z.boolean(), modelTimeMs: natural }).parse(JSON.parse(saved))
      const sameWorker = createHash('sha256').update(readFileSync(join(dir, 'worker.json'))).digest('hex') === checkpoint.workerSha256
      return { status: checkpoint.pauseRequested && sameWorker ? 'PAUSED_CHECKPOINTED' as const : 'INTERRUPTED' as const,
        checkpoint: checkpoint.generation, committedOffers: checkpoint.offered, modelTimeMs: checkpoint.modelTimeMs }
    }
    return { status: 'FAILED' as const, error: 'WORKER_EXITED' }
  }
  return {
    status: stopPending(dir) ? ('STOPPING' as const) : ('RUNNING' as const),
    worker,
  }
}
export function coreStatus(dir: string) {
  manifest(dir)
  const state = lastState(dir)
  const bytes = readOptional(join(dir, 'progress.json'))
  return {
    ...state,
    source: 'SIMULATED_EXOGENOUS',
    progress: bytes === null ? null : snapshot.parse(JSON.parse(bytes)),
  }
}
export function requestCoreStop(dir: string) {
  const meta = manifest(dir)
  const status = lastState(dir)
  if (status.status === 'STOPPING') syncDirectory(dir)
  if (status.status !== 'RUNNING') return status
  if (meta.controlVersion !== 1) throw Error('RUN_STOP_UNSUPPORTED')
  const stopping = decideTerminal(dir, 'STOP')
  const after = lastState(dir)
  if (after.status !== 'RUNNING') return after
  return stopping
    ? { status: 'STOPPING' }
    : { status: 'RUNNING', disposition: 'COMPLETION_CLAIMED' }
}
