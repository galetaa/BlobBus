// Invoked under the per-run flock by dashboard. The lock covers review,
// simulation and publication of the terminal receipt, including BFF restarts.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCore, json } from './core-run.js'
import { digest } from './plan.js'
import { syncDirectory } from './core-stop.js'
const [control, ...args] = process.argv.slice(2)
if (!control) throw Error('MISSING_RUN_DIRECTORY')
const dir = join(control, 'output'),
  receipt = join(control, 'outcome.json')
async function execute() {
  if (!existsSync(dir)) {
    await runCore(
      [...args.slice(0, 5), dir, ...args.slice(5)],
      undefined,
      control,
    )
  }
  // Reacquiring the lock after an interruption can recover a fully published
  // result. A partial output directory is retained for inspection.
  if (!existsSync(join(dir, 'result.json'))) throw Error('WORKER_EXITED')
  return { resultSha256: digest(readFileSync(join(dir, 'result.json'))) }
}
if (!existsSync(receipt)) {
  let outcome
  try {
    outcome = await execute()
  } catch (e) {
    const code = e instanceof Error ? e.message : ''
    outcome = {
      error: [
        'STALE_DRY_RUN',
        'DRY_RUN_INFEASIBLE',
        'INSUFFICIENT_STORAGE',
        'WORKER_EXITED',
      ].includes(code)
        ? code
        : 'BENCHMARK_EXECUTION_FAILED',
    }
  }
  const tmp = receipt + '.tmp'
  writeFileSync(tmp, json(outcome) + '\n', { mode: 0o600, flush: true })
  renameSync(tmp, receipt)
  syncDirectory(control)
}
