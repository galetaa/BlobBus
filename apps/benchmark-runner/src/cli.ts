import { once } from 'node:events'
import { verifyCohort } from './verify-cohort.js'
import { cohort } from './cohort.js'
import { fixtureReplay } from './fixture.js'
import { study } from './plan.js'

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  if (args.length === 3 && args[0] === 'verify' && args[1] === 'cohort') {
    console.log(JSON.stringify(await verifyCohort(args[2]!)))
    return
  }
  if (args[0] === 'dry-run' && args[1] === 'cohort') {
    const [, , scenario, seedText, content] = args
    const plan = study(),
      row = plan.core.find((r) => r.id === scenario)
    const seed = Number(seedText)
    if (
      args.length !== 5 ||
      !row ||
      String(seed) !== seedText ||
      !Object.values(plan.seeds).flat().includes(seed) ||
      (content !== 'zero80' && content !== 'pseudorandom')
    )
      throw Error(
        'Usage: bench -- dry-run cohort CORE_SCENARIO SEED pseudorandom|zero80',
      )
    for await (const record of cohort(row, seed, content, plan.version)) {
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
  console.error(error.message)
  process.exitCode = 1
})
