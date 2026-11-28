import assert from 'node:assert/strict'
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { coreProfile, json } from '../dist/core-profile.js'
import { coreOptions, previewCore } from '../dist/core-preview.js'
import { runCore } from '../dist/core-run.js'
import { verifyCore } from '../dist/verify-core.js'
import { digest } from '../dist/plan.js'

const params = ['W1-01', '1', 'pseudorandom', 'medium', 'blobbus_v1']

test('reviewed run writes the exact forecast cohort and enforces the selected budget at replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-core-review-'))
  const target = join(dir, 'run')
  const budget = '100000000000000000'
  try {
    const preview = await previewCore(await coreProfile(params, budget))
    assert.equal(preview.startAllowed, true)
    assert.equal(preview.workload.offered, 193)
    assert.equal(preview.workload.steady, 176)
    assert.deepEqual(await readdir(dir), [])
    const flags = [
      '--budget-wei',
      budget,
      '--review-sha256',
      preview.reviewSha256,
    ]
    await assert.rejects(
      runCore([...params.slice(0, 4), 'auto_current_v1', target, ...flags]),
      /STALE_DRY_RUN/,
    )
    assert.deepEqual(await readdir(dir), [])
    const generated = await runCore([...params, target, ...flags])
    const result = JSON.parse(await readFile(join(target, 'result.json')))
    const cohort = await readFile(join(target, 'cohort.jsonl.gz'))
    assert.equal(result.inputDigest, preview.workload.offeredRowsSha256)
    assert.equal(cohort.length, preview.workload.cohortGzipBytes)
    assert.equal(digest(cohort), preview.workload.cohortGzipSha256)
    assert.equal(
      preview.minimumOutputBytes,
      cohort.length + (await stat(join(target, 'manifest.json'))).size,
    )
    assert.equal(result.manifestSha256, preview.manifestSha256)
    assert.equal(result.reviewSha256, preview.reviewSha256)
    assert.ok(
      generated.results[0].finalizedWei +
        generated.results[0].upperReservedWei <=
        BigInt(budget),
    )
    assert.equal((await verifyCore(target)).verified, true)
    await writeFile(
      join(target, 'dry-run.json'),
      json({ ...preview, startAllowed: false }),
    )
    await assert.rejects(verifyCore(target), /DRY_RUN_REPLAY_MISMATCH/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unfunded and gas-capped branches carry reasons and cannot authorize a reviewed run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-zero-budget-'))
  try {
    const profile = await coreProfile([...params.slice(0, 4), 'paired'], '0')
    const unfunded = await previewCore(profile)
    assert.equal(unfunded.policies.length, 8)
    assert.equal(unfunded.startAllowed, false)
    for (const branch of ['calldata', 'blob'])
      assert.equal(
        unfunded.firstSingletonQuote[branch].reason,
        'BUDGET_EXHAUSTED',
      )
    await assert.rejects(
      runCore([
        ...params.slice(0, 4),
        'paired',
        join(dir, 'run'),
        '--budget-wei',
        '0',
        '--review-sha256',
        unfunded.reviewSha256,
      ]),
      /DRY_RUN_INFEASIBLE/,
    )
    assert.deepEqual(await readdir(dir), [])
    const limited = await coreProfile([...params.slice(0, 4), 'paired'])
    for (const head of limited.trace)
      head.gasLimit = String(unfunded.firstSingletonQuote.blob.gasLimit)
    const preview = await previewCore(limited)
    assert.equal(preview.firstSingletonQuote.calldata.reason, 'GAS_CAP')
    assert.equal(preview.firstSingletonQuote.blob.feasible, true)
    for (const policy of preview.policies)
      assert.equal(
        policy.initialQuoteFeasible,
        policy.requiredTransport !== 'CALLDATA',
      )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('budget syntax and option grammar reject ambiguous or excessive values', async () => {
  for (const amount of ['1.5', '1e2', '-1', '01', '9'.repeat(78), '0\n'])
    await assert.rejects(coreProfile(params, amount), /INVALID_BUDGET_LIMIT/)
  for (const args of [
    ['--budget-wei'],
    ['--review-sha256', 'x'],
    ['--budget-wei', '3', '--budget-wei', '4'],
    ['--rpc', 'http://localhost'],
  ])
    assert.throws(() => coreOptions(args, true))
  assert.throws(() => coreOptions(['--review-sha256', 'a'.repeat(64)], false))
})
