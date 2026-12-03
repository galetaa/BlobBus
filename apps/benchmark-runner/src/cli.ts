import { PausedCheckpoint } from './group-checkpoint.js'
import { once } from 'node:events'
import { failureTimeline } from './faults.js'
import { verifyCohort } from './verify-cohort.js'
import { cohort } from './cohort.js'
import { fixtureReplay } from './fixture.js'
import { study } from './plan.js'
import { isResearchRun } from './experiments.js'

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  if (args.length === 2 && args[0] === 'campaign' && args[1] === 'identity') {
    const { coreProfile } = await import('./core-profile.js')
    const { manifest } = await coreProfile(['W1-01', '1001', 'pseudorandom', 'medium', 'paired'])
    const keys = ['runtimeSha256', 'lockfileSha256', 'node', 'modelSha256', 'designSha256', 'calibrationSha256'] as const
    console.log(JSON.stringify(Object.fromEntries(keys.map((key) => [key, manifest[key]]))))
    return
  }
  if (args.length === 2 && ((args[0] === 'experiment' && args[1] === 'list') || (args[0] === 'profiles' && args[1] === 'research'))) {
    const { experimentCatalog } = await import('./experiments.js')
    console.log(JSON.stringify(experimentCatalog()))
    return
  }
  if (args[0] === 'experiment' && args[1] === 'matrix') {
    const { experimentMatrix } = await import('./experiments.js')
    if (args.length > 3 || !['smoke', 'training', 'held-out'].includes(args[2] ?? 'smoke')) throw Error('Usage: experiment matrix [smoke|training|held-out]')
    console.log(JSON.stringify(experimentMatrix((args[2] ?? 'smoke') as 'smoke' | 'training' | 'held-out')))
    return
  }
  if (args[0] === 'experiment' && args[1] === 'run-pair') {
    const { runExperimentPair } = await import('./experiment-pair.js')
    const { json } = await import('./core-profile.js')
    console.log(json(await runExperimentPair(args.slice(2))))
    return
  }
  if (args[0] === 'experiment' && args[1] === 'compare') {
    if (args.length !== 4) throw Error('Usage: experiment compare REFERENCE_DIR VARIANT_DIR')
    const { compareExperiments } = await import('./experiment-pair.js')
    const { json } = await import('./core-profile.js')
    console.log(json(await compareExperiments(args[2]!, args[3]!)))
    return
  }
  if (args[0] === 'report' && args[1] === 'experiment') {
    if (args.length < 3 || args.length > 4) throw Error('Usage: report experiment RUN_DIR [RESULT_SHA256]')
    const { readExperimentReport } = await import('./verify-experiment.js')
    console.log(JSON.stringify(readExperimentReport(args[2]!, args[3])))
    return
  }
  if (args.length === 2 && args[0] === 'profiles' && args[1] === 'core') {
    const p = study()
    console.log(
      JSON.stringify({
        environment: 'LOCAL_SIMULATION',
        version: p.version,
        designSha256: p.freezeSha256,
        profiles: p.core,
        defaults: p.defaults,
        seeds: Object.fromEntries(
          Object.entries(p.seeds).map(([group, seeds]) => [
            group,
            seeds.map(String),
          ]),
        ),
        policies: p.presets,
        feeProfiles: p.feeProfiles,
        timelineMs: p.timeline,
        maxBudgetWei: p.resources.totalBudgetWei,
      }),
    )
    return
  }
  if (args[0] === 'report' && args[1] === 'core') {
    if (args.length !== 4)
      throw Error('Usage: bench -- report core RUN_DIR RESULT_SHA256')
    const { readCoreAnalysis } = await import('./core-analysis.js')
    console.log(JSON.stringify(await readCoreAnalysis(args[2]!, args[3]!)))
    return
  }
  if (args.length === 3 && args[0] === 'status' && args[1] === 'core') {
    const { coreStatus } = await import('./core-stop.js')
    console.log(JSON.stringify(coreStatus(args[2]!)))
    return
  }
  if (args.length === 3 && args[0] === 'stop' && args[1] === 'core') {
    const { requestCoreStop } = await import('./core-stop.js')
    console.log(JSON.stringify(requestCoreStop(args[2]!)))
    return
  }
  if (args.length === 3 && args[0] === 'verify' && args[1] === 'core') {
    const { verifyCore } = await import('./verify-core.js')
    console.log(JSON.stringify(await verifyCore(args[2]!)))
    return
  }
  if (args[0] === 'dry-run' && args[1] === 'core') {
    if (isResearchRun(args.slice(2))) {
      const { experimentProfile, experimentOptions } = await import('./experiments.js')
      const { previewExperiment } = await import('./experiment-run.js')
      const { json } = await import('./core-profile.js')
      console.log(json(await previewExperiment(await experimentProfile(args.slice(2, 7), experimentOptions(args.slice(7))))))
      return
    }
    const { coreProfile, json } = await import('./core-profile.js')
    const { coreOptions, previewCore } = await import('./core-preview.js')
    const options = coreOptions(args.slice(7), false)
    console.log(
      json(
        await previewCore(
          await coreProfile(args.slice(2, 7), options.budgetLimitWei, options.selectionSource),
        ),
      ),
    )
    return
  }
  if (args[0] === 'run' && args[1] === 'core') {
    if (isResearchRun(args.slice(2))) {
      const { runExperiment } = await import('./experiment-run.js')
      const { json } = await import('./core-profile.js')
      console.log(json(await runExperiment(args.slice(2), undefined, undefined, undefined, process.env.BB_CAMPAIGN_CONTROL_DIR)))
      return
    }
    const { runCore, json } = await import('./core-run.js')
    console.log(json(await runCore(args.slice(2), undefined, undefined, process.env.BB_CAMPAIGN_CONTROL_DIR)))
    return
  }
  if (
    args.length === 2 &&
    args[0] === 'report' &&
    args[1] === 'saturated-fairness'
  ) {
    const { saturatedFairness } = await import('./saturated-fairness.js')
    console.log(JSON.stringify(await saturatedFairness()))
    return
  }
  if (
    args.length === 2 &&
    args[0] === 'report' &&
    args[1] === 'paid-receipts'
  ) {
    const { paidFixture } = await import('./paid-fixture.js')
    console.log(JSON.stringify(await paidFixture()))
    return
  }
  if (
    args.length === 2 &&
    args[0] === 'report' &&
    args[1] === 'gas-calibration'
  ) {
    const { calibration } = await import('./calibration.js')
    console.log(JSON.stringify(await calibration()))
    return
  }
  if (
    args.length === 3 &&
    args[0] === 'dry-run' &&
    args[1] === 'failures' &&
    args[2] === 'W7-outages'
  ) {
    const plan = study()
    console.log(
      JSON.stringify({
        source: 'SIMULATED_FAILURES',
        freezeSha256: plan.freezeSha256,
        scenario: plan.availability.id,
        base: plan.availability.base,
        observations: failureTimeline(plan.availability),
      }),
    )
    return
  }
  if (
    args.length === 3 &&
    (args[0] === 'verify' || args[0] === 'report') &&
    args[1] === 'cohort'
  ) {
    console.log(
      JSON.stringify(await verifyCohort(args[2]!, args[0] === 'report')),
    )
    return
  }
  if (args[0] === 'dry-run' && args[1] === 'cohort') {
    const [, , scenario, seedText, content] = args
    const plan = study(),
      selected = plan.offeredScenario(scenario)
    const seed = Number(seedText)
    if (
      args.length !== 5 ||
      !selected ||
      ((selected.boundary || selected.scenarioId !== selected.row.id) &&
        content !== 'pseudorandom') ||
      String(seed) !== seedText ||
      !Object.values(plan.seeds).flat().includes(seed) ||
      (content !== 'zero80' && content !== 'pseudorandom')
    )
      throw Error(
        'Usage: bench -- dry-run cohort OFFERED_SCENARIO SEED pseudorandom|zero80',
      )
    for await (const record of cohort(
      selected.row,
      seed,
      content,
      plan.version,
      1920000,
      selected,
    )) {
      if (!process.stdout.write(JSON.stringify(record) + '\n'))
        await once(process.stdout, 'drain')
    }
    return
  }
  if (args.length === 2 && args[0] === 'dry-run' && args[1] === 'fixture') {
    console.log(JSON.stringify(await fixtureReplay()))
    return
  }
  const [action, split = 'smoke', format] = args
  if (
    args.length > 3 ||
    !['dry-run', 'verify'].includes(action ?? '') ||
    !['smoke', 'training', 'held-out', 'training-grid'].includes(split) ||
    (format !== undefined && format !== '--jsonl') ||
    (action === 'verify' && args.length !== 1)
  )
    throw Error(
      'Usage: bench -- verify | dry-run fixture | dry-run [smoke|training|training-grid|held-out] [--jsonl]',
    )
  const plan = study()
  if (action === 'verify') {
    console.log(
      JSON.stringify({
        version: plan.version,
        freezeSha256: plan.freezeSha256,
        traceHashes: plan.traceHashes,
      }),
    )
    return
  }
  const counts = { core: 0, fault: 0 }
  const rows =
    split === 'training-grid'
      ? plan.trainingGrid()
      : plan.runs(split as 'smoke' | 'training' | 'held-out')
  for (const row of rows) {
    counts[row.series]++
    if (
      format === '--jsonl' &&
      !process.stdout.write(JSON.stringify(row) + '\n')
    )
      await once(process.stdout, 'drain')
  }
  if (!format)
    console.log(
      JSON.stringify({
        split,
        mode: 'dry-run',
        ...counts,
        freezeSha256: plan.freezeSha256,
      }),
    )
}
main().catch((error: Error) => {
  if (error instanceof PausedCheckpoint) {
    console.log(JSON.stringify({ status: 'PAUSED_CHECKPOINTED', directory: error.directory, offered: error.offered }))
    return
  }
  console.error(error.message)
  process.exitCode = 1
})
