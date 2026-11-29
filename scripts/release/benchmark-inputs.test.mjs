// Run inside the clean staged release, where Git history is unavailable.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { calibration } from '../../apps/benchmark-runner/dist/calibration.js'
import { referenceAnalysis } from '../../apps/dashboard/dist/benchmark-import.js'

const evidence = 'infra/evidence/'
async function document(name) {
  return JSON.parse(await readFile(evidence + name, 'utf8'))
}
test('packaged Benchmark Lab opens every pinned reference and rebuilds both ZIP variants', async (t) => {
  assert.deepEqual(await calibration(), await document('benchmark-gas-electra.json'))
  const { verifiedRuns } = await document('benchmark-core/verification.json')
  assert(verifiedRuns.length > 0)
  for (const { resultSha256 } of verifiedRuns) await referenceAnalysis(resultSha256)
  const dir = await mkdtemp(join(tmpdir(), 'bb-release-export-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { archives } = await document('benchmark-export/verification.json')
  const privateArchives = await document('benchmark-export/payload-archives.json')
  const ordinary = archives[0]
  const withPayload = privateArchives.find((entry) => entry.resultSha256 === ordinary.resultSha256)
  assert.equal(ordinary.requiresPayloadScope, false)
  assert.equal(withPayload.requiresPayloadScope, true)
  for (const entry of [ordinary, withPayload]) {
    const out = join(dir, entry.sha256 + '.zip')
    const actual = JSON.parse(execFileSync('python3', [
      '-B', 'apps/benchmark-runner/analysis/export_core.py', entry.source, out,
      ...(entry.requiresPayloadScope ? ['--include-payload'] : []),
    ], { encoding: 'utf8' }))
    assert.equal(actual.resultSha256, entry.resultSha256)
    assert.equal(actual.sha256, entry.sha256)
    assert.equal(actual.byteLength, entry.byteLength)
    assert.equal(createHash('sha256').update(await readFile(out)).digest('hex'), entry.sha256)
  }
  t.diagnostic(JSON.stringify({ analyzedRuns: verifiedRuns.length, verifiedExports: 2 }))
})
