// A dashboard-owned, bounded, detached process. The outer flock protects this
// entire lifecycle, including BFF restarts and verification of a finished output.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { researchSelection, researchPreview, researchReport } from '@blobbus/config/benchmark-research'
import { experimentProfile } from './experiments.js'
import { runExperiment } from './experiment-run.js'
import { verifyExperiment, readExperimentReport } from './verify-experiment.js'
import { decideTerminal, syncDirectory } from './core-stop.js'
import { digest } from './plan.js'
import { json } from './core-profile.js'
import { workerIdentity } from './core-worker.js'

const requestSchema = z.strictObject({
  selection: researchSelection, preview: researchPreview,
  maxRunMs: z.number().int().min(1000).max(600000),
  maxOutputBytes: z.number().int().min(1048576).max(268435456),
})
const control = process.argv[2] ?? ''
if (!control || process.argv.length !== 3) throw Error('INVALID_RESEARCH_WORKER_ARGUMENTS')
const outcome = join(control, 'outcome.json'), output = join(control, 'output')
function publish(name: string, value: unknown) {
  const file = join(control, name), temp = file + '.tmp'
  writeFileSync(temp, json(value) + '\n', { mode: 0o600, flush: true })
  renameSync(temp, file); syncDirectory(control)
}
let expired = false
function stop() { decideTerminal(control, 'STOP') }
process.on('SIGTERM', stop); process.on('SIGINT', stop)
if (!existsSync(outcome)) {
  let timer: ReturnType<typeof setTimeout> | undefined, hard: ReturnType<typeof setTimeout> | undefined
  try {
    publish('worker.json', workerIdentity())
    const bytes = readFileSync(join(control, 'request.json'))
    if (bytes.length > 1048576) throw Error('RESEARCH_REQUEST_INVALID')
    const request = requestSchema.parse(JSON.parse(bytes.toString()))
    const { selection: s, preview } = request
    timer = setTimeout(() => {
      expired = true; stop()
      hard = setTimeout(() => {
        publish('outcome.json', { status: 'FAILED', error: 'RESEARCH_TIME_LIMIT', verification: { status: 'UNAVAILABLE' } })
        process.exit(1)
      }, 30000)
    }, request.maxRunMs)
    const args = [s.profileId, s.seed, s.content, s.fee, s.preset]
    const profile = await experimentProfile(args, { experiment: s.experiment, budgetLimitWei: s.budgetLimitWei })
    if (digest(json(profile.manifest) + '\n') !== preview.manifestSha256) throw Error('STALE_RESEARCH_PREFLIGHT')
    if (!existsSync(output)) await runExperiment([...args, output, '--experiment', s.experiment, '--budget-wei', s.budgetLimitWei], undefined, control, request.maxOutputBytes)
    if (!existsSync(join(output, 'result.json'))) throw Error('RESEARCH_WORKER_INTERRUPTED')
    const report = researchReport.parse(readExperimentReport(output))
    if (report.result.manifestSha256 !== preview.manifestSha256
      || (report.result.stop?.phase !== 'GENERATING' && report.result.inputDigest !== preview.workload.offeredRowsSha256)) throw Error('RESEARCH_PREFLIGHT_MISMATCH')
    let verification
    try {
      const verified = await verifyExperiment(output)
      verification = { status: 'VERIFIED', resultSha256: verified.resultSha256, checkedAt: new Date().toISOString(), error: null }
    } catch {
      verification = { status: 'FAILED', resultSha256: report.resultSha256, checkedAt: new Date().toISOString(), error: 'RESEARCH_REPLAY_FAILED' }
    }
    publish('report.json', report)
    publish('outcome.json', { status: report.result.status, resultSha256: report.resultSha256,
      reportSha256: digest(readFileSync(join(control, 'report.json'))),
      error: expired ? 'RESEARCH_TIME_LIMIT' : null, verification })
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    publish('outcome.json', { status: 'FAILED', error: [
      'STALE_RESEARCH_PREFLIGHT', 'RESEARCH_WORKER_INTERRUPTED', 'RESEARCH_PREFLIGHT_MISMATCH', 'RESEARCH_OUTPUT_LIMIT',
    ].includes(code) ? code : 'RESEARCH_EXECUTION_FAILED', verification: { status: 'UNAVAILABLE' } })
  } finally {
    clearTimeout(timer); clearTimeout(hard)
  }
}
