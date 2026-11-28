import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const [checkout, output] = process.argv.slice(2)
if (!checkout || !output)
  throw Error(
    'Usage: node reproduce.mjs <clean checkout> <new output directory>',
  )
const load = (path) => import(pathToFileURL(resolve(checkout, path)))
const read = async (name) =>
  JSON.parse(await readFile(new URL(name, import.meta.url)))
const { runCore } = await load('apps/benchmark-runner/dist/core-run.js')
const { verifyCore } = await load('apps/benchmark-runner/dist/verify-core.js')
const { verifyPublication } = await load(
  'apps/benchmark-runner/test-support/verify-publication.mjs',
)
const run = await read('run.json'),
  analyzed = await read('analysis.json')
const s = run.selection,
  dir = resolve(output)
const receipt = await runCore(
  [
    s.profileId,
    s.seed,
    s.content,
    s.fee,
    s.preset,
    dir,
    '--budget-wei',
    s.budgetLimitWei,
    '--review-sha256',
    run.review.reviewSha256,
  ],
  run.outcome.stop,
)
assert.equal(receipt.resultSha256, run.outcome.resultSha256)
const ledger = await verifyCore(dir)
assert.ok(ledger.verified)
async function compare(expected, path) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      resolve(checkout, 'apps/benchmark-runner/dist/cli.js'),
      'report',
      'core',
      path,
      expected.resultSha256,
    ],
    { maxBuffer: 2097152 },
  )
  assert.deepEqual(JSON.parse(stdout), expected)
  return {
    resultSha256: expected.resultSha256,
    cliMatchesApi: true,
    ...(await verifyPublication(expected, path)),
  }
}
const historical = await read('reference-analysis.json')
console.log(
  JSON.stringify({
    ledger,
    managed: await compare(analyzed, dir),
    historical: await compare(
      historical,
      join(checkout, 'infra/evidence/benchmark-core/W1-01/medium/1'),
    ),
  }),
)
