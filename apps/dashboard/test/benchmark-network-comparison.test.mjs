import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditObservedArm, pairedObservedArms, comparisonSha256, comparisonJson, createNetworkComparisonPlan,
  networkQualificationCells, runNetworkComparison, comparisonStartCommand } from '../dist/benchmark-network-comparison.js'
const { structuredClone, AbortController } = globalThis
const hash = digit => digit.repeat(64), ev = '0x' + hash('e')
const pins = { workloadSha256: hash('a'), resourcesSha256: hash('b'), resetSnapshotSha256: hash('c') }
const runtime = hash('d')
function specimen(row, paid = 900719925474099312345n) {
  const tx = '0x' + hash('1'), block = '0x' + hash('2'), profile = hash('f')
  const run = { source: 'LOCAL_EL_CL', provenance: 'OBSERVED_NETWORK', activeFork: 'electra', seed: String(row.seed),
    workloadSha256: row.workloadSha256, manifestDigest: hash('5'), createdAt: '2026-01-01T00:00:00.000Z',
    lifecycle: 'COMPLETED', completeness: 'COMPLETE', resultSha256: null, needsResume: false,
    researchComparison: { preset: row.preset, profileSha256: profile },
    progress: { applied: null, finalizedWei: String(paid), provisionalWei: '0', upperReservedWei: '0', unknownAdmissions: 0, finalized: 1,
      planned: 1, offered: 1, accepted: 1, rejected: 0, included: 1, verifiedAvailable: 1, censored: 0,
      uniquePlanned: 1, uniqueOffered: 1, uniqueAccepted: 1, paidTransactions: 1, paidRevertedTransactions: 0, elapsedMs: 2520000 },
    receipts: [{ transactionHash: tx, blockHash: block, blockNumber: '12', gasUsed: String(paid), effectiveGasPrice: '1', blobGasUsed: '0', blobGasPrice: '0', actualWei: String(paid), state: 'FINALIZED', success: true, transport: 'CALLDATA' }],
    eventOutcomes: [{ eventId: ev, plannedAtMs: 120000, admission: 'ACCEPTED', attempts: 1,
      offeredAt: '2026-01-01T00:02:00.000Z', acceptedAt: '2026-01-01T00:02:00.000Z', errorCode: null }],
    eventObservations: [{ eventId: ev, found: true, included: true, transactionHashes: [tx], verified: true, available: true, finalized: true }] }
  const resultEncoding = JSON.stringify(run)
  run.resultSha256 = createHash('sha256').update(resultEncoding).digest('hex')
  return { version: 'bb1-observed-network-comparison-arm-v1', source: 'LOCAL_EL_CL', row, runtimeSha256: runtime,
    profileSha256: profile, ...pins, initial: { genesisHash: '0x' + hash('3'), headHash: '0x' + hash('4'), headNumber: '0', nonce: '0' }, run, resultEncoding,
    membership: [{ transactionHash: tx, eventIds: [ev], actualPreset: row.preset, profileSha256: profile }],
    dispatch: [{ eventId: ev, acceptedAt: '2026-01-01T00:02:00.000Z', deadlineAt: '2026-01-01T00:03:00.000Z', firstRpcAcceptedAt: '2026-01-01T00:02:01.000Z' }],
    faultEvidence: { required: false, verified: false, observations: [] }, independentApplicationObservation: null }
}
function seal(arm) {
  arm.resultEncoding = JSON.stringify({ ...arm.run, resultSha256: null, needsResume: false })
  arm.run.resultSha256 = createHash('sha256').update(arm.resultEncoding).digest('hex')
}

test('network qualification declares all 144 arms; one cell remains an explicit slice', () => {
  const full = createNetworkComparisonPlan(networkQualificationCells().map(c => ({ ...c, ...pins })), runtime)
  assert.equal(full.rows.length, 144)
  assert.equal(full.scope, 'QUALIFICATION_MATRIX')
  assert.equal(full.rows.filter(r => r.series === 'FAULT_QUALIFICATION').length, 24)
  const slice = createNetworkComparisonPlan([{ scenario: 'W1-1', seed: 2001, fork: 'electra', ...pins }], runtime)
  assert.equal(slice.scope, 'DECLARED_NETWORK_SLICE')
  assert.equal(slice.rows.length, 8)
  assert.throws(() => createNetworkComparisonPlan([{ scenario: 'W1-1', seed: 2001, fork: 'fulu', ...pins }], runtime))
})

test('crash before run creation reuses the exact durable start review and key and rejects command drift', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-network-start-command-'))
  try {
    const actor = randomUUID(), row = 'electra/W1-1/2001/blobbus_v1'
    const selection = { configId: 'isolated', workloadId: 'w1', source: 'LOCAL_EL_CL', preset: 'blobbus_v1', budgetLimitWei: '100', allowSpend: true }
    const body = { selection, reviewId: randomUUID(), reviewSha256: hash('a'), reason: 'Pinned isolated fixture' }
    const first = await comparisonStartCommand(directory, row, actor, selection, async () => body)
    assert.deepEqual(first.body, body)
    const before = await readFile(join(directory, 'start-command.json'))
    const resumed = await comparisonStartCommand(directory, row, actor, selection, async () => assert.fail('must not preflight again'))
    assert.deepEqual(resumed, first)
    assert.deepEqual(await readFile(join(directory, 'start-command.json')), before)
    await assert.rejects(comparisonStartCommand(directory, row, randomUUID(), selection, async () => body), /START_CONTEXT_MISMATCH/)
    await assert.rejects(comparisonStartCommand(directory, row, actor, { ...selection, budgetLimitWei: '101' }, async () => body), /START_CONTEXT_MISMATCH/)
    const changed = JSON.parse(before); changed.idempotencyKey = randomUUID()
    await writeFile(join(directory, 'start-command.json'), JSON.stringify(changed))
    await assert.rejects(comparisonStartCommand(directory, row, actor, selection, async () => body), /START_CHECKSUM_MISMATCH/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('independent arithmetic retains huge integer money, rejects unmatched/foreign cost and preserves unresolved results', () => {
  const plan = createNetworkComparisonPlan([{ scenario: 'W1-1', seed: 2001, fork: 'electra', ...pins }], runtime)
  const left = specimen(plan.rows.at(-1), 900719925474099312345n), right = specimen(plan.rows[5], 900719925474099312350n)
  assert.equal(pairedObservedArms(left, right, runtime).costDifferenceWeiAtEqualCoverage, '-5')
  assert.equal(pairedObservedArms(left, right, runtime).causalFeeEffectClaim, false)
  const reencoded = JSON.parse(comparisonJson(left))
  assert.equal(auditObservedArm(reencoded, plan.rows.at(-1), runtime).settled, true)
  reencoded.run.receipts[0].actualWei = '1'; seal(reencoded)
  assert.throws(() => auditObservedArm(reencoded, reencoded.row, runtime), /ARITHMETIC/)
  const foreign = structuredClone(left); foreign.membership[0].eventIds = ['0x' + hash('8')]
  assert.throws(() => auditObservedArm(foreign, foreign.row, runtime), /NOT_ATTRIBUTABLE/)
  const pending = structuredClone(left); pending.run.progress.upperReservedWei = '100'; pending.run.completeness = 'UNRESOLVED'; seal(pending)
  assert.equal(pairedObservedArms(pending, right, runtime).costDifferenceWeiAtEqualCoverage, null)
  assert.equal(pairedObservedArms(pending, right, runtime).descriptiveSavingFraction, null)
  const different = structuredClone(right); different.resourcesSha256 = hash('9')
  assert.throws(() => pairedObservedArms(left, different, runtime), /MISMATCH/)
  const negative = structuredClone(left); negative.run.receipts[0].gasUsed = '-1'; negative.run.receipts[0].actualWei = '-1'; negative.run.progress.finalizedWei = '-1'; seal(negative)
  assert.throws(() => auditObservedArm(negative, negative.row, runtime))
  const duplicate = structuredClone(left); duplicate.run.receipts.push({ ...duplicate.run.receipts[0], blockHash: '0x' + hash('6') }); seal(duplicate)
  assert.throws(() => auditObservedArm(duplicate, duplicate.row, runtime), /DUPLICATE_CANONICAL_TRANSACTION/)
  const noProof = structuredClone(left); noProof.run.eventObservations[0].transactionHashes = []; seal(noProof)
  assert.throws(() => auditObservedArm(noProof, noProof.row, runtime), /COMPLETED_RECEIPT_PROOF_MISSING/)
  const missingRequest = structuredClone(left); missingRequest.run.progress.planned = 2; seal(missingRequest)
  assert.throws(() => auditObservedArm(missingRequest, missingRequest.row, runtime), /COUNT_CONSERVATION_MISMATCH/)
  const schedule = structuredClone(right); schedule.run.eventOutcomes[0].plannedAtMs++; seal(schedule)
  assert.throws(() => pairedObservedArms(left, schedule, runtime), /UNMATCHED_NETWORK_PAIR_COHORT/)
})

test('a repeated warmup event retains its first-offer cohort when its duplicate is planned during steady measurement', () => {
  const plan = createNetworkComparisonPlan([{ scenario: 'W1-1', seed: 2001, fork: 'electra', ...pins }], runtime)
  const left = specimen(plan.rows.at(-1)), right = specimen(plan.rows[5])
  for (const arm of [left, right]) {
    const original = { ...arm.run.eventOutcomes[0], plannedAtMs: 10000, offeredAt: '2026-01-01T00:00:10.000Z' }
    arm.run.eventOutcomes = [original, { ...arm.run.eventOutcomes[0], lastResult: 'DUPLICATE' }]
    arm.run.progress.planned = 2; arm.run.progress.offered = 2; arm.run.progress.accepted = 2
    seal(arm)
  }
  const pair = pairedObservedArms(left, right, runtime)
  assert.equal(pair.conditionalP95DifferenceMs, null)
  assert.equal(pair.missFractionDifference, null)
  assert.equal(pair.completedCount.variant, 1)
})

test('orchestrator preserves missing capabilities, refuses matrix omissions and detects changed archived arms on resume', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-network-pair-'))
  try {
    const plan = createNetworkComparisonPlan([{ scenario: 'W1-1', seed: 2001, fork: 'electra', ...pins }], runtime)
    const unavailable = { capabilities: async () => ({ available: false, reasons: ['NO_DISPOSABLE_STACK'] }), execute: async () => assert.fail('must not send') }
    const blocked = await runNetworkComparison(plan, comparisonSha256(plan), join(directory, 'blocked'), unavailable, new AbortController().signal)
    assert.equal(blocked.status, 'BLOCKED'); assert.equal(blocked.observed, 0); assert.equal(blocked.expected, 8)
    const omitted = { ...plan, rows: plan.rows.slice(1) }
    await assert.rejects(runNetworkComparison(omitted, comparisonSha256(omitted), join(directory, 'bad'), unavailable, new AbortController().signal), /COVERAGE_MISMATCH/)
    let executions = 0
    const fixtureDriver = { capabilities: async () => ({ available: true, reasons: [] }), execute: async row => { executions++; return specimen(row) } }
    const target = join(directory, 'fixture-artifacts')
    const report = await runNetworkComparison(plan, comparisonSha256(plan), target, fixtureDriver, new AbortController().signal)
    assert.equal(report.observed, 8); assert.equal(report.pairs.length, 7)
    await runNetworkComparison(plan, comparisonSha256(plan), target, fixtureDriver, new AbortController().signal)
    assert.equal(executions, 8)
    const path = join(target, plan.rows[0].id, 'arm.json'), body = JSON.parse(await readFile(path))
    body.profileSha256 = hash('0'); await writeFile(path, JSON.stringify(body))
    await assert.rejects(runNetworkComparison(plan, comparisonSha256(plan), target, fixtureDriver, new AbortController().signal), /CHECKSUM_MISMATCH/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
