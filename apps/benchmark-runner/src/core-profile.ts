import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { calibration } from './calibration.js'
import { coreModel } from './core-model.js'
import { digest, study } from './plan.js'

export const json = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x))
function fingerprint() {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const sha = createHash('sha256')
  for (const dir of [
    'apps/benchmark-runner',
    'packages/chain',
    'packages/config',
    'packages/protocol',
    'packages/scheduler',
  ]) {
    const base = join(root, dir, 'dist')
    for (const name of readdirSync(base, { recursive: true, encoding: 'utf8' })
      .filter((n) => n.endsWith('.js'))
      .sort())
      sha.update(
        dir + '/' + name + '\0' + digest(readFileSync(join(base, name))) + '\n',
      )
  }
  return {
    runtimeSha256: sha.digest('hex'),
    lockfileSha256: digest(readFileSync(join(root, 'pnpm-lock.yaml'))),
    node: process.version,
  }
}
export async function coreProfile(args: string[], budgetLimitWei?: string) {
  const [scenario, seedText, content, fee, preset] = args
  const plan = study(),
    model = coreModel()
  const row = plan.core.find((r) => r.id === scenario),
    seed = Number(seedText)
  const grid = preset === 'training-grid'
  const presets =
    grid || preset === 'paired'
      ? plan.presets
      : plan.presets.filter((p) => p === preset)
  if (
    args.length !== 5 ||
    !row ||
    (grid && !plan.seeds.training.includes(seed)) ||
    String(seed) !== seedText ||
    !Object.values(plan.seeds).flat().includes(seed) ||
    (content !== 'pseudorandom' && content !== 'zero80') ||
    !fee ||
    !presets.length
  )
    throw Error(
      'Usage: bench -- run core SCENARIO SEED pseudorandom|zero80 FEE_PROFILE paired|training-grid|PRESET',
    )
  const designBudgetWei = plan.resources.totalBudgetWei
  if (budgetLimitWei !== undefined) {
    if (
      !/^(0|[1-9][0-9]{0,77})$/.test(budgetLimitWei) ||
      BigInt(budgetLimitWei) > BigInt(plan.resources.totalBudgetWei)
    )
      throw Error('INVALID_BUDGET_LIMIT')
    plan.resources.totalBudgetWei = budgetLimitWei
  }
  const trace = plan.trace(fee)
  const gas = await calibration(),
    fixed = BigInt(gas.blobExecutionGas)
  const configurations = presets.flatMap((preset) =>
    (grid
      ? plan.configurations(preset)
      : [{ timeoutMs: null, fillBasisPoints: null }]
    ).map(({ timeoutMs, fillBasisPoints }) => ({
      preset,
      timeoutMs,
      fillBasisPoints,
      journal: grid
        ? [preset, timeoutMs ?? 'fixed', fillBasisPoints ?? 'fixed'].join('.')
        : preset,
    })),
  )
  const manifest = {
    ...(grid ? { mode: 'training-grid', configurations } : {}),
    ...(plan.resources.totalBudgetWei !== designBudgetWei && {
      resourceProfile: 'CUSTOM_BUDGET',
      designBudgetWei,
    }),
    controlVersion: 1,
    version: model.version,
    source: model.series,
    ...fingerprint(),
    modelSha256: model.sha256,
    designSha256: plan.freezeSha256,
    traceSha256: plan.traceHashes[fee],
    calibrationSha256: digest(json(gas)),
    blobExecutionGas: gas.blobExecutionGas,
    scenario: row.id,
    seed,
    content,
    fee,
    presets,
    resources: plan.resources,
    horizonMs: plan.censorAtMs,
  }
  return {
    row,
    plan,
    trace,
    fixed,
    configurations,
    manifest,
    model,
    grid,
    seed,
    content,
  } as const
}
