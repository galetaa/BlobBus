import { observationClock } from './observations.js'

type Outage = 'rpc-unavailable' | 'lost-response' | 'archive-unavailable'
type WindowFault = { kind: Outage; atMs: number; durationMs: number }
type ReorgFault = { kind: 'pre-final-reorg'; atMs: number; depth: number }
export interface FailureScenario {
  id: string
  base: string
  faults: (WindowFault | ReorgFault)[]
}
export interface AdversarialScenario {
  id: string
  base: string
  duplicatePercent: number
  invalidSignaturePercent: number
  injections: (
    | {
        kind: 'withhold-predecessor'
        offeredOrdinal: number
        releaseAfterMs: number
      }
    | { kind: 'authorized-conflict'; offeredOrdinal: number }
    | { kind: 'max-size'; offeredOrdinal: number; payloadBytes: number }
  )[]
}
type FaultObservation =
  | { observedAtMs: number; kind: Outage; state: 'start' | 'end' }
  | { observedAtMs: number; kind: 'pre-final-reorg'; depth: number }

// This input belongs to the simulated chain and RPC, never to an online policy.
// A transport observes a failure only when the relevant operation takes place.
export function failureTimeline(s: FailureScenario): FaultObservation[] {
  const points: FaultObservation[] = []
  for (const f of s.faults) {
    if (!Number.isSafeInteger(f.atMs) || f.atMs < 0)
      throw Error('INVALID_FAILURE_TIME')
    if (f.kind === 'pre-final-reorg') {
      if (!Number.isSafeInteger(f.depth) || f.depth < 1)
        throw Error('INVALID_REORG_DEPTH')
      points.push({ observedAtMs: f.atMs, kind: f.kind, depth: f.depth })
    } else {
      if (
        !Number.isSafeInteger(f.durationMs) ||
        f.durationMs <= 0 ||
        !Number.isSafeInteger(f.atMs + f.durationMs)
      )
        throw Error('INVALID_OUTAGE_WINDOW')
      points.push(
        { observedAtMs: f.atMs, kind: f.kind, state: 'start' },
        { observedAtMs: f.atMs + f.durationMs, kind: f.kind, state: 'end' },
      )
    }
  }
  return points.sort((a, b) => a.observedAtMs - b.observedAtMs)
}

export function failureClock(s: FailureScenario) {
  const next = observationClock(failureTimeline(s))
  const active = new Map<Outage, number>()
  return (observedAtMs: number) => {
    const reorgDepths: number[] = []
    for (const p of next(observedAtMs)) {
      if (p.kind === 'pre-final-reorg') reorgDepths.push(p.depth)
      else
        active.set(
          p.kind,
          (active.get(p.kind) ?? 0) + (p.state === 'start' ? 1 : -1),
        )
    }
    return {
      rpcAvailable: !active.get('rpc-unavailable'),
      // A lost reply follows execution of the call, so durable intents must
      // reconcile. It is distinct from an unavailable endpoint before a call.
      dropRpcReply: !!active.get('lost-response'),
      archiveAvailable: !active.get('archive-unavailable'),
      reorgDepths,
    }
  }
}
