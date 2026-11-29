import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FailureScenario, AdversarialScenario } from './faults.js'
import type { CoreRow, BoundaryScenario } from './workload.js'
import type { Preset } from './presets.js'
import { feeTrace, type FeeDesign } from './fees.js'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const protocol = resolve(root, 'apps/benchmark-runner/protocol')
export const digest = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex')

// Changing the study inputs starts a new protocol version, before held-out runs.
const expectedIndexSha256 =
  '2bd751f7cea941c00552dc7dca9aefc2534b433074de6ae897582304037d08b4'

function verifiedFiles() {
  const sums = readFileSync(resolve(protocol, 'SHA256SUMS'), 'utf8')
  const freezeSha256 = digest(sums)
  if (freezeSha256 !== expectedIndexSha256) throw Error('STUDY_FREEZE_MISMATCH')
  const files = new Map<string, Buffer>()
  for (const line of sums.trimEnd().split('\n')) {
    const entry = /^([a-f0-9]{64}) {2}([a-zA-Z0-9/_.-]+)$/.exec(line)
    if (
      !entry ||
      entry[2]!.split('/').includes('..') ||
      entry[2]!.startsWith('/')
    )
      throw Error('INVALID_FREEZE_INDEX')
    const name = entry[2]!
    const bytes = readFileSync(resolve(root, name))
    if (files.has(name) || digest(bytes) !== entry[1])
      throw Error('FREEZE_INPUT_CHANGED ' + name)
    files.set(name, bytes)
  }
  return { files, freezeSha256 }
}
type Split = 'smoke' | 'training' | 'held-out'
interface Design {
  version: string
  seeds: Record<Split, number[]>
  presets: Preset[]
  feeProfiles: string[]
  faultFeeProfile: string
  timelineMs: { warmup: number; steady: number; drain: number }
  resources: {
    queueCap: number
    producerCap: number
    producerUrgentRateBytesPerS: number
    producerUrgentBurstBytes: number
    globalUrgentRateBytesPerS: number
    globalUrgentBurstBytes: number
    totalBudgetWei: string
    startingBalanceWei: string
    maxFeePerGasWei: string
    maxFeePerBlobGasWei: string
    deadlineMs: number[]
    guardMs: number
    normalReservePercent: number
  }
  analysis: { censorAtMs: number }
  ablations: {
    costWait: boolean[]
    transport: ('BLOB' | 'CALLDATA')[]
    selection: ('EDF-only' | 'DRR-only' | 'per-lane-negative-control')[]
    normalReservePercent: number[]
    ewmaAlphaTenths: number[]
    guardMs: number[]
    archiveVerification: ('off-diagnostic-only')[]
    b6PrefixBytes: number[]
  }
  adverse: string[]
  tuningBudget: {
    maxConfigurationsPerPreset: number
    timeoutsMs: number[]
    fillBasisPoints: number[]
    applicable: Record<string, ('timeout' | 'fill')[]>
  }
}
export function study() {
  const { files, freezeSha256 } = verifiedFiles()
  function input(name: string) {
    const b = files.get('apps/benchmark-runner/protocol/' + name)
    if (!b) throw Error('MISSING_FREEZE_INPUT ' + name)
    return b.toString('utf8')
  }
  // Only bytes matching the study's checked-in digest index are decoded here.
  const design: Design = JSON.parse(input('design.json'))
  const workloads: {
    defaults: {
      content: string[]
      producerCount: number
      lanesPerProducer: number
      producerWeights: number[]
      classPercent: number[]
      arrivalModel: string
      sourceDistribution: string
    }
    core: CoreRow[]
    faults: (
      | { id: string }
      | FailureScenario
      | AdversarialScenario
      | BoundaryScenario
    )[]
  } = JSON.parse(input('workloads.json'))
  const availability = workloads.faults.find(
    (s): s is FailureScenario => 'faults' in s && s.id === 'W7-outages',
  )
  if (!availability) throw Error('W7_MISSING')
  function offeredScenario(id: unknown) {
    const direct = workloads.core.find((r) => r.id === id)
    if (direct) return { row: direct, scenarioId: direct.id }
    const fault = workloads.faults.find((v) => v.id === id)
    if (fault && 'preloadedEvents' in fault) {
      const row: CoreRow = {
        id: fault.id,
        arrivalsPerSecond: '0',
        producerCount: fault.producers,
        payloadBytes: 0,
      }
      return { row, scenarioId: fault.id, boundary: fault }
    }
    if (!fault || !('base' in fault)) return undefined
    const row = workloads.core.find((v) => v.id === fault.base)
    if (!row) throw Error('MISSING_BASE_WORKLOAD')
    return {
      row,
      scenarioId: fault.id,
      ...('injections' in fault ? { adversarial: fault } : {}),
    }
  }
  const fees: FeeDesign = JSON.parse(input('fees.json'))
  const traceHashes: Record<string, string> = {}
  for (const profile of fees.profiles) {
    const trace = feeTrace(fees, profile, design.analysis.censorAtMs)
    const jsonl = trace.map((p) => JSON.stringify(p) + '\n').join('')
    if (jsonl !== input(profile.id + '.jsonl'))
      throw Error('FEE_TRACE_DRIFT ' + profile.id)
    traceHashes[profile.id] = digest(jsonl)
  }
  function* runs(split: Split) {
    for (const [series, rows] of [
      ['core', workloads.core],
      ['fault', workloads.faults],
    ] as const) {
      for (const { id: scenario } of rows)
        for (const content of series === 'core'
          ? workloads.defaults.content
          : ['pseudorandom'])
          for (const fee of series === 'core'
            ? design.feeProfiles
            : [design.faultFeeProfile])
            for (const seed of design.seeds[split])
              for (const preset of design.presets)
                yield {
                  split,
                  series,
                  source: 'simulation',
                  scenario,
                  content,
                  fee,
                  traceSha256: traceHashes[fee],
                  seed,
                  preset,
                }
    }
  }
  function configurations(preset: Preset) {
    const grid = design.tuningBudget
    const axes = grid.applicable[preset]!
    const timeouts = axes.includes('timeout') ? grid.timeoutsMs : [null]
    const fills = axes.includes('fill') ? grid.fillBasisPoints : [null]
    if (timeouts.length * fills.length > grid.maxConfigurationsPerPreset)
      throw Error('TUNING_BUDGET_EXCEEDED')
    return timeouts.flatMap((timeoutMs) =>
      fills.map((fillBasisPoints) => ({ timeoutMs, fillBasisPoints })),
    )
  }
  function* trainingGrid() {
    for (const row of runs('training')) {
      if (row.series !== 'core') continue
      for (const config of configurations(row.preset))
        yield { ...row, ...config }
    }
  }
  return {
    version: design.version,
    timeline: design.timelineMs,
    resources: design.resources,
    censorAtMs: design.analysis.censorAtMs,
    fees,
    trace(profile: string) {
      const spec = fees.profiles.find((p) => p.id === profile)
      if (!spec) throw Error('UNKNOWN_FEE_PROFILE')
      return feeTrace(fees, spec, design.analysis.censorAtMs)
    },
    core: workloads.core,
    defaults: workloads.defaults,
    feeProfiles: design.feeProfiles,
    faultFeeProfile: design.faultFeeProfile,
    ablations: design.ablations,
    adverse: design.adverse,
    offeredScenario,
    availability,
    seeds: design.seeds,
    presets: design.presets,
    freezeSha256,
    traceHashes,
    runs,
    trainingGrid,
    configurations,
  }
}
