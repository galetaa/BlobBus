// Run this file with a clean implementation checkout and a fresh output path.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout, output] = process.argv.slice(2)
if (!checkout || !output)
  throw Error('Usage: node reproduce.mjs <checkout> <new output directory>')
const fromCheckout = (path) => import(pathToFileURL(resolve(checkout, path)))
const read = async (name) =>
  JSON.parse(await readFile(new URL(name, import.meta.url)))
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const { runCore } = await fromCheckout('apps/benchmark-runner/dist/core-run.js')
const { verifyCore } = await fromCheckout(
  'apps/benchmark-runner/dist/verify-core.js',
)
const { projectAnalysis } = await fromCheckout(
  'packages/config/dist/benchmark-analysis.js',
)
const { verifyAnalysis } = await fromCheckout(
  'apps/dashboard/test/benchmark-analysis.mjs',
)
const card = await read('run.json')
const report = await read('analysis.json')
const { profileId, seed, content, fee, preset, budgetLimitWei } = card.selection
const dir = resolve(output)
const simulation = await runCore(
  [
    profileId,
    seed,
    content,
    fee,
    preset,
    dir,
    '--budget-wei',
    budgetLimitWei,
    '--review-sha256',
    card.review.reviewSha256,
  ],
  card.outcome.stop,
)
assert.equal(simulation.resultSha256, card.outcome.resultSha256)
const verified = await verifyCore(dir)
assert.equal(verified.verified, true)
assert.equal(verified.resultSha256, report.resultSha256)
const raw = await readFile(join(dir, 'result.json'))
assert.equal(digest(raw), report.resultSha256)
assert.deepEqual(projectAnalysis(JSON.parse(raw), digest(raw)), report)
await verifyAnalysis(report, dir)
const imported = await read('reference-analysis.json')
const historical = resolve(
  checkout,
  'infra/evidence/benchmark-core/W1-01/medium/1',
)
assert.equal(
  digest(await readFile(join(historical, 'result.json'))),
  imported.resultSha256,
)
await verifyAnalysis(imported, historical)
console.log(
  JSON.stringify({
    verified,
    historicalResultSha256: imported.resultSha256,
    latencyStages: 6,
    phases: 2,
    comparedWithEventRows: true,
  }),
)
