import { once } from 'node:events'
import { fixtureReplay } from './fixture.js'
import { study } from './plan.js'

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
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
