import { coreProfile, json } from './core-profile.js'
import { digest, study } from './plan.js'
import { feeTrace } from './fees.js'
import type { Preset } from './presets.js'

// This extension is versioned independently of the immutable v1 held-out study.
// Delays below are declared simulation parameters, never measured CPU/network data.
export const researchModel = Object.freeze({
  version: 'bb1-research-replay-v1',
  source: 'SIMULATED_EXOGENOUS',
  catalogVersion: 'bb1-experiments-v1',
  rpcRetryMs: 1000,
  archiveRetryMs: 1000,
  archiveFetchMs: 20,
  verificationMsPerRecord: 2,
  verificationMsPer4096Bytes: 1,
  faultSemantics: {
    rpcUnavailable: 'Broadcast and chain observation fail; already accepted transactions may still mine. Reservations remain until observed finality.',
    lostReply: 'Broadcast executes once, response is lost, intent is UNKNOWN. Query/rebroadcast preserves signed intent and nonce; observed receipt reconciles it.',
    reorg: 'Replace the last depth non-final canonical blocks with empty alternate blocks, roll back provisional debits and reinclude the same nonce intents. Orphan costs are not canonical paid costs.',
    archiveUnavailable: 'Retrieval starts after observed inclusion: BLOB retrieval retries through the archive; CALLDATA retrieval uses RPC. Content verification and canonical finality are independent gates; consumer applies only after both. A short outage recovered before finality may affect availability latency without delaying application.',
    verification: 'Input signatures and canonical encoding are real checks. Reader verification duration is an explicit deterministic overhead model, not a real archive/KZG benchmark.',
    conflict: 'Authentic evidence at the same lane/sequence blocks future admission and unprepared selection. Invalid signatures retain no lane evidence. Duplicate accepted events return idempotently.',
  },
  adverse: {
    'monotone-price-rise': { executionGasUsedPercent: 60, blobsUsed: 7 },
    'long-sparse-tail': { denseUntilMs: 600000, tailRateDivisor: 100 },
    'budget-starvation': { totalBudgetWei: '200000000000000000' },
  },
})
export interface ExperimentPolicy {
  costWait: boolean
  transport: 'AUTO' | 'BLOB' | 'CALLDATA'
  selection: 'EDF-DRR' | 'EDF-only' | 'DRR-only' | 'per-lane-negative-control'
  normalReservePercent: number
  ewmaAlphaTenths: number
  guardMs: number
  archiveVerification: 'on' | 'off-diagnostic-only'
  b6PrefixBytes: number
}
export const referencePolicy: Readonly<ExperimentPolicy> = Object.freeze({
  costWait: true,
  transport: 'AUTO',
  selection: 'EDF-DRR',
  normalReservePercent: 20,
  ewmaAlphaTenths: 2,
  guardMs: 2000,
  archiveVerification: 'on',
  b6PrefixBytes: 32768,
})
export interface ExperimentVariant {
  id: string
  factor: keyof ExperimentPolicy | 'reference' | 'adverse'
  value: string | number | boolean
  targetPresets: Preset[]
  policy: ExperimentPolicy
  adverse: string | null
  diagnosticOnly: boolean
  negativeControl: boolean
  equalsReference: boolean
}
const slug = (value: string | number | boolean) => String(value).toLowerCase()
export function experimentCatalog() {
  const plan = study()
  const variants: ExperimentVariant[] = [{
    id: 'reference', factor: 'reference', value: 'reference',
    targetPresets: [...plan.presets], policy: { ...referencePolicy },
    adverse: null, diagnosticOnly: false, negativeControl: false,
    equalsReference: true,
  }]
  for (const [rawFactor, values] of Object.entries(plan.ablations)) {
    const factor = rawFactor as keyof ExperimentPolicy
    for (const value of values) {
      const policy = { ...referencePolicy, [factor]: value }
      variants.push({
        id: `${factor}-${slug(value)}`, factor, value,
        targetPresets: [factor === 'b6PrefixBytes' ? 'amfs_adapt_v1' : 'blobbus_v1'],
        policy,
        adverse: null,
        diagnosticOnly: factor === 'archiveVerification',
        negativeControl: value === 'per-lane-negative-control',
        equalsReference: value === referencePolicy[factor],
      })
    }
  }
  for (const adverse of plan.adverse) {
    if (!(adverse in researchModel.adverse)) throw Error('UNIMPLEMENTED_ADVERSE_SCENARIO')
    variants.push({
      id: `adverse-${adverse}`, factor: 'adverse', value: adverse,
      targetPresets: [...plan.presets], policy: { ...referencePolicy },
      adverse, diagnosticOnly: false, negativeControl: false, equalsReference: false,
    })
  }
  const definition = {
    version: researchModel.catalogVersion,
    model: researchModel,
    designSha256: plan.freezeSha256,
    referencePolicy,
    variants,
    faultScenarios: ['W6-duplicates-1', 'W6-duplicates-10', 'W7-outages'],
    evidenceClass: 'LOCAL_SIMULATION',
    qualification: 'Executable simulation; does not substitute for local EL+CL or testnet fault qualification.',
  }
  return { ...definition, catalogSha256: digest(json(definition)) }
}
export function experimentVariant(id = 'reference') {
  const variant = experimentCatalog().variants.find((v) => v.id === id)
  if (!variant) throw Error('UNKNOWN_EXPERIMENT')
  return variant
}
export function experimentPolicy(variant: ExperimentVariant, preset: Preset) {
  return variant.targetPresets.includes(preset)
    ? { ...variant.policy }
    : { ...referencePolicy }
}
export function experimentOptions(args: string[]) {
  let experiment = 'reference', budgetLimitWei: string | undefined
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1]
    if (!key || !value || seen.has(key)) throw Error('INVALID_EXPERIMENT_OPTIONS')
    seen.add(key)
    if (key === '--experiment') experiment = value
    else if (key === '--budget-wei') budgetLimitWei = value
    else throw Error('INVALID_EXPERIMENT_OPTIONS')
  }
  experimentVariant(experiment)
  return { experiment, budgetLimitWei }
}
export function isResearchRun(args: readonly string[]) {
  return /^W[67]-/.test(args[0] ?? '') || args.includes('--experiment')
}
export async function experimentProfile(
  args: string[], options = experimentOptions([]),
) {
  const plan = study(), selected = plan.offeredScenario(args[0])
  if (!selected || selected.boundary || args[4] === 'training-grid')
    throw Error('INVALID_EXPERIMENT_PROFILE')
  const variant = experimentVariant(options.experiment)
  const fault = selected.scenarioId !== selected.row.id
  if (fault && (args[2] !== 'pseudorandom' || args[3] !== plan.faultFeeProfile || variant.adverse))
    throw Error('INVALID_FAULT_PROFILE')
  const base = await coreProfile([selected.row.id, ...args.slice(1)], options.budgetLimitWei)
  if (!base.configurations.some((c) => variant.targetPresets.includes(c.preset)))
    throw Error('EXPERIMENT_TARGET_NOT_SELECTED')
  if (variant.adverse === 'budget-starvation') {
    const cap = BigInt(researchModel.adverse['budget-starvation'].totalBudgetWei)
    base.plan.resources.totalBudgetWei = String(BigInt(base.plan.resources.totalBudgetWei) < cap
      ? BigInt(base.plan.resources.totalBudgetWei) : cap)
  }
  let trace = base.trace
  if (variant.adverse === 'monotone-price-rise') {
    const original = plan.fees.profiles.find((f) => f.id === args[3])!
    trace = feeTrace(plan.fees, {
      ...original, id: original.id + '-monotone-price-rise-v1',
      gasUsedPercentCycle: [researchModel.adverse['monotone-price-rise'].executionGasUsedPercent],
      blobsUsedCycle: [researchModel.adverse['monotone-price-rise'].blobsUsed],
    }, plan.censorAtMs)
  }
  const catalog = experimentCatalog()
  const row = variant.adverse === 'long-sparse-tail' ? {
    ...base.row, sparseTail: {
      fromMs: researchModel.adverse['long-sparse-tail'].denseUntilMs,
      rateDivisor: researchModel.adverse['long-sparse-tail'].tailRateDivisor,
    },
  } : base.row
  const failure = selected.scenarioId === 'W7-outages' ? plan.availability
    : { id: selected.scenarioId, base: selected.row.id, faults: [] }
  const research = {
    catalogVersion: catalog.version,
    catalogSha256: catalog.catalogSha256,
    experiment: variant,
    model: researchModel,
    failure,
    inputTransformation: variant.adverse === 'long-sparse-tail'
      ? researchModel.adverse['long-sparse-tail'] : null,
    guarantee: variant.diagnosticOnly ? 'DIAGNOSTIC_UNVERIFIED_READER' : 'MODELED_VERIFIED_READER',
  }
  const manifest = {
    ...base.manifest,
    version: researchModel.version,
    baseModelVersion: base.model.version,
    scenario: selected.scenarioId,
    baseScenario: selected.row.id,
    offeredRow: row,
    traceSha256: digest(trace.map((h) => json(h) + '\n').join('')),
    resources: base.plan.resources,
    research: { ...research, experimentSha256: digest(json(research)) },
    invocation: { args, options },
  }
  return { ...base, row, trace, manifest, selected, variant, failure }
}
export type ExperimentProfile = Awaited<ReturnType<typeof experimentProfile>>

// A deliberately explicit small matrix: no post-result scenario selection and no
// accidental Cartesian expansion. Every row is a fresh reference/variant pair.
export function experimentMatrix(split: 'smoke' | 'training' | 'held-out') {
  const plan = study(), catalog = experimentCatalog()
  if (!(split in plan.seeds)) throw Error('INVALID_EXPERIMENT_SPLIT')
  const rows: object[] = []
  for (const seed of plan.seeds[split]) {
    for (const scenario of catalog.faultScenarios)
      rows.push({ scenario, seed, content: 'pseudorandom', fee: 'medium', preset: 'paired', experiment: 'reference', series: 'fault' })
    for (const variant of catalog.variants.filter((v) => v.factor !== 'reference')) {
      const scenario = variant.factor === 'selection' && variant.negativeControl ? 'W4-20-100'
        : ['selection', 'normalReservePercent', 'guardMs'].includes(variant.factor) ? 'W5-90-124'
        : variant.factor === 'b6PrefixBytes' ? 'W3-burst' : 'W1-1'
      const preset = variant.factor === 'adverse' ? 'paired' : variant.targetPresets[0]!
      const common = { scenario, seed, content: 'pseudorandom', fee: 'medium', preset, series: variant.factor === 'adverse' ? 'adverse' : 'ablation' }
      rows.push({ ...common, experiment: 'reference', pair: variant.id })
      rows.push({ ...common, experiment: variant.id, pair: variant.id })
    }
  }
  const matrix = { version: 'bb1-experiment-matrix-v1', split, catalogSha256: catalog.catalogSha256, rows,
    pairing: 'Same frozen input/seed/content/fee/resource limits; one policy factor per ablation. Adverse transformations are separate scenario comparisons. Defaults are explicit duplicate reference controls.',
    statisticalClaim: split === 'smoke' ? 'NONE_SMOKE_ONLY' : 'NOT_EXECUTED_BY_MATRIX_COMMAND' }
  return { ...matrix, matrixSha256: digest(json(matrix)) }
}
