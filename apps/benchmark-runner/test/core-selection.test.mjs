import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { coreProfile } from '../dist/core-profile.js'
import { coreOptions } from '../dist/core-preview.js'
import { runCore } from '../dist/core-run.js'
import { readCoreAnalysis } from '../dist/core-analysis.js'
import { verifyCore } from '../dist/verify-core.js'
import { digest, study } from '../dist/plan.js'
const execute = promisify(execFile)

// Explicit synthetic input exercises the selected-configuration contract. This
// is not a training result; campaign qualification only seals actual five-seed
// selection produced by select_training.py after independent ledger replay.
async function selectionFixture(dir) {
  const plan = study()
  const { manifest } = await coreProfile(['W1-01', '1001', 'pseudorandom', 'medium', 'paired'])
  const cell = { ...manifest }
  delete cell.seed
  const policies = Object.fromEntries([...plan.presets].reverse().map((preset) => {
    const grid = plan.configurations(preset)
    const defaults = { timeoutMs: grid.some(c => c.timeoutMs !== null) ? 60000 : null,
      fillBasisPoints: grid.some(c => c.fillBasisPoints !== null) ? 7500 : null }
    return [preset, { default: defaults, selected: { ...defaults } }]
  }))
  policies.calldata_batched_v1.selected.timeoutMs = 15000
  const input = { kind: 'TRAINING_SELECTION', cell,
    inputs: plan.seeds.training.map(seed => ({ seed, manifestSha256: '1'.repeat(64), resultSha256: '2'.repeat(64), offeredRowsSha256: '3'.repeat(64) })),
    selectionCodeSha256: '4'.repeat(64), policies }
  const file = join(dir, 'synthetic-training-selection.json')
  const save = async () => {
    const bytes = Buffer.from(JSON.stringify(input) + '\n')
    await writeFile(file, bytes)
    return { file, sha256: digest(bytes) }
  }
  return { input, save, source: await save() }
}

test('held-out executes distinct selected settings, retains default aliases and replays portable pinned selection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-selected-'))
  try {
    const fixture = await selectionFixture(dir)
    const args = ['W1-01', '2001', 'pseudorandom', 'medium', 'selected']
    const profile = await coreProfile(args, undefined, fixture.source)
    assert.equal(profile.configurations.length, 9)
    assert.deepEqual(profile.manifest.arms.calldata_batched_v1, { default: 'calldata_batched_v1', selected: 'calldata_batched_v1.selected' })
    assert.deepEqual(profile.manifest.arms.blobbus_v1, { default: 'blobbus_v1', selected: 'blobbus_v1' })
    const directory = join(dir, 'run')
    const result = await runCore([...args, directory, '--selection-file', fixture.source.file, '--selection-sha256', fixture.source.sha256])
    const baseline = result.results.find(r => r.configuration.journal === 'calldata_batched_v1')
    const selected = result.results.find(r => r.configuration.journal === 'calldata_batched_v1.selected')
    assert.equal(baseline.configuration.timeoutMs, 60000)
    assert.equal(selected.configuration.timeoutMs, 15000)
    assert.notEqual(baseline.steady.conditionalAcceptedToRpcP95Ms, selected.steady.conditionalAcceptedToRpcP95Ms)
    const analysis = await readCoreAnalysis(directory, result.resultSha256)
    assert.equal(analysis.policies.length, 9)
    assert(analysis.policies.some(policy => policy.journal === 'calldata_batched_v1.selected'))
    await rm(fixture.source.file)
    assert.equal((await verifyCore(directory)).verified, true)
    const archive = join(dir, 'selected.zip')
    const exported = JSON.parse((await execute('python3', ['-B', fileURLToPath(new URL('../analysis/export_core.py', import.meta.url)), directory, archive])).stdout)
    const checked = JSON.parse((await execute('python3', ['-B', fileURLToPath(new URL('../analysis/verify_bundle.py', import.meta.url)), archive, exported.sha256])).stdout)
    assert.equal(checked.verified, true)
    const bundle = JSON.parse((await execute('python3', ['-B', '-c',
      "import sys,zipfile,json,hashlib; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({'selection':hashlib.sha256(z.read('training-selection.json')).hexdigest(),'selectedJournal':'traces/calldata_batched_v1.selected.jsonl.gz' in z.namelist()}))", archive])).stdout)
    assert.equal(bundle.selection, fixture.source.sha256)
    assert.equal(bundle.selectedJournal, true)
    const copied = await readFile(join(directory, 'training-selection.json'))
    await writeFile(join(directory, 'training-selection.json'), Buffer.concat([copied, Buffer.from(' ')]))
    await assert.rejects(verifyCore(directory), /TRAINING_SELECTION_CHECKSUM_MISMATCH/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('selection rejects held-out leakage, wrong context, non-grid settings and missing pins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-selection-invalid-'))
  try {
    const fixture = await selectionFixture(dir)
    const args = ['W1-01', '2001', 'pseudorandom', 'medium', 'selected']
    await assert.rejects(coreProfile(args, undefined, { ...fixture.source, sha256: '0'.repeat(64) }), /CHECKSUM_MISMATCH/)
    await assert.rejects(coreProfile(['W1-01', '1001', 'pseudorandom', 'medium', 'selected'], undefined, fixture.source), /SPLIT_MISMATCH/)
    await assert.rejects(coreProfile(['W1-1', ...args.slice(1)], undefined, fixture.source), /CONTEXT_MISMATCH/)
    fixture.input.inputs[0].seed = 2001
    await assert.rejects(coreProfile(args, undefined, await fixture.save()), /SPLIT_MISMATCH/)
    fixture.input.inputs[0].seed = 1001
    fixture.input.policies.calldata_batched_v1.selected.timeoutMs = 1
    await assert.rejects(coreProfile(args, undefined, await fixture.save()), /OUTSIDE_FROZEN_GRID/)
    assert.throws(() => coreOptions(['--selection-file', 'file'], true), /MISSING_SELECTION/)
    assert.throws(() => coreOptions(['--selection-sha256', '0'.repeat(64)], true), /MISSING_SELECTION/)
    await assert.rejects(coreProfile(args), /Usage/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
