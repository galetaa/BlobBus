import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { readApplication } from '@blobbus/config/files'
import { ComparisonJournal } from '../dist/benchmark-network-comparison-journal.js'

// Metadata and controlled-adapter fixtures for durable scheduling/storage tests.
// Cloned envelopes below are not claimed as fresh authentic signatures or paid
// network measurements. The production adapter has separate real-crypto tests.
const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
export const envelope = JSON.parse(readFileSync(new URL('event.json', fixtures)))
export const manifest = readApplication(fileURLToPath(new URL('application.json', fixtures)), readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(), fileURLToPath(new URL('../../../packages/config/schemas/', import.meta.url)))
export const id = n => '0x' + BigInt(n).toString(16).padStart(64, '0')
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const actor = { userId: randomUUID(), session: 's'.repeat(43) }
export function inspection() {
  const limits = { totalBudgetWei: '1000000000000000000000000000000', maxFeePerGas: '2', maxPriorityFeePerGas: '1', maxFeePerBlobGas: '1', maxGasLimit: '1000000' }
  return { genesisHash: id(1), headNumber: '1', headHash: id(2), nonce: '0', latestNonce: '0',
    budget: { reservedWei: '0', finalizedWei: '0', remainingWei: limits.totalBudgetWei, overcommitted: false, payer: '0x' + '2'.repeat(40), limits, deployment: { ...limits }, ledgerRevision: '1', appId: manifest.appId, version: 1 },
    runtime: { appId: manifest.appId, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, revision: '1', intakePaused: false, dispatchPaused: false, queueSize: 0, signedAttempts: '0', unknownAttempts: '0', halt: null },
    policy: { appId: manifest.appId, version: 1, baseVersion: null, revision: '1', state: 'ACTIVE', configDigest: 'a'.repeat(64), activatedBy: null,
      document: { version: 1, scheduler: { algorithm: 'blobbus_v1', weights: {} }, globalCap: 100000, producerCap: 5000, urgentMs: 30001, standardMs: 60001, bulkMs: 300001, producerRate: 100000, producerBurst: 100000, globalRate: 100000, globalBurst: 100000 } } }
}
export function fixture(t, count = 1, scenario = 'W1-1') {
  const dir = mkdtempSync(join(tmpdir(), 'bb-comparison-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workload = { version: 'network-workload-v1', seed: '2001', durationMs: 1920000, warmupMs: 120000,
    research: { version: 'bb1-network-workload-v1', scenario, designSha256: 'd'.repeat(64), sourceOfferedRowsSha256: 'e'.repeat(64), signingDomain: 'public-test-fixture-rebound-to-private-network' },
    events: Array.from({ length: count }, (_, i) => ({ offerAtMs: 0, envelope: { ...envelope, expectedEventId: id(i + 1), sequence: String(i + 1), previousEventId: id(i) } })) }
  const raw = JSON.stringify(workload), workloadSha = createHash('sha256').update(raw).digest('hex')
  const path = join(dir, 'workload.json'); writeFileSync(path, raw, { mode: 0o600 })
  const env = { id: 'comparison', label: 'Isolated fixture', source: 'LOCAL_EL_CL', enabled: true, allowSpend: true,
    publisherOrigin: 'http://127.0.0.1:10001', readerOrigin: 'http://127.0.0.1:10002', publisherCredentialFile: join(dir, 'publisher.key'), readerCredentialFile: join(dir, 'reader.key'),
    publisherControlCredentialFile: join(dir, 'control.key'), deploymentManifestFile: join(dir, 'deployment.json'), deploymentManifestSha256: 'b'.repeat(64), elUrlFile: join(dir, 'el'), clUrlFile: join(dir, 'cl'),
    rpcSourceId: 'comparison-fixture', consensusGenesisValidatorsRoot: id(3), policyDigest: 'a'.repeat(64), payer: inspection().budget.payer,
    maxBudgetWei: inspection().budget.limits.totalBudgetWei, releaseCommit: 'c'.repeat(40), dedicatedPayer: true, pollIntervalMs: 30000, drainTimeoutMs: 600000, maxScanBlocks: 4096,
    workloads: [{ id: 'one', label: 'Immutable signed inputs', file: path, sha256: workloadSha }] }
  const configPath = join(dir, 'config.json'); writeFileSync(configPath, JSON.stringify({ version: 1, environments: [env] }), { mode: 0o600 })
  const selection = { configId: env.id, workloadId: 'one', source: 'LOCAL_EL_CL', preset: 'blobbus_v1', budgetLimitWei: env.maxBudgetWei, allowSpend: true }
  return { dir, env, configPath, selection, workload, workloadSha, directory: join(dir, 'journal') }
}
export function prepared(envelope) {
  return { eventId: envelope.expectedEventId, laneId: id(1000000), sequence: envelope.sequence, previousEventId: envelope.previousEventId,
    valid: true, authenticAuthorized: true, reason: null, upperEstimateWei: '1', possibleTransports: ['CALLDATA'] }
}
export function initialRun(f, reviewId, now) {
  return { configDigest: hash(f.env), reviewId,
    baseline: { firstBlock: '1', firstNonce: '0', finalizedWei: '0', ceilingWei: f.env.maxBudgetWei }, admissionDeadline: now + 1920000, observationDeadline: now + 2520000,
    initial: { genesisHash: id(1), headHash: id(2), headNumber: '1', nonce: '0' },
    checkpoint: null, lastSampleAt: null, scanCaughtUp: false, finalityAvailable: false, finalSweepObserved: 0, senderFinalizedDeltaWei: '0', pendingNonce: '0', latestNonce: '0',
    view: { kind: 'NETWORK_EXECUTION', runId: randomUUID(), actorId: actor.userId, appId: manifest.appId, source: 'LOCAL_EL_CL', environment: 'DEVNET', provenance: 'OBSERVED_NETWORK', selection: f.selection,
      workloadSha256: f.workloadSha, releaseCommit: f.env.releaseCommit, policyDigest: f.env.policyDigest, manifestDigest: manifest.digest, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract,
      genesisHash: id(1), activeFork: 'electra', seed: '2001', createdAt: new Date(now).toISOString(), startedAt: null, finishedAt: null, lifecycle: 'RUNNING', completeness: 'UNRESOLVED', phase: 'ADMITTING', needsResume: false, errorCode: null,
      researchComparison: { preset: 'blobbus_v1', profileSha256: 'f'.repeat(64) },
      progress: { planned: f.workload.events.length, uniquePlanned: 0, uniqueOffered: 0, uniqueAccepted: 0, offered: 0, accepted: 0, rejected: 0, unknownAdmissions: 0,
        included: 0, finalized: 0, verifiedAvailable: 0, censored: f.workload.events.length, applied: null, finalizedWei: '0', provisionalWei: '0', upperReservedWei: '0', paidRevertedTransactions: 0, paidTransactions: 0, elapsedMs: 0 },
      receipts: [], limitations: ['Controlled metadata regression, not a paid network run.'], resultSha256: null } }
}
export function journalFixture(t, count = 1) {
  const f = fixture(t, count), journal = new ComparisonJournal(f.directory), now = Date.now(), reviewId = randomUUID()
  t.after(() => { try { journal.close() } catch { /* The reopen regression closes this handle explicitly. */ } })
  const { events, ...metadata } = f.workload
  const review = { view: { reviewId, reviewSha256: 'a'.repeat(64), selection: f.selection, observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60000).toISOString(), startAllowed: true,
    reasonCodes: [], workloadSha256: f.workloadSha, expectedEvents: count, durationMs: 1920000, warmupMs: 120000, seed: '2001', policyDigest: f.env.policyDigest, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract,
    genesisHash: id(1), activeFork: 'electra', upperEstimateWei: String(count), enforceableCeilingWei: f.env.maxBudgetWei, possibleTransports: ['CALLDATA'], provenance: 'LIVE_PREFLIGHT_NO_PUBLICATION' },
    fingerprint: 'a'.repeat(64), actorId: actor.userId, configDigest: hash(f.env), workloadSha: f.workloadSha, metadata, inspection: inspection(), prepared: count, checked: count, startChecked: count, upperWei: String(count), transports: ['CALLDATA'] }
  journal.createReview(review, f.workload)
  // Only the storage-scale fixture bulk-seeds preverified metadata. The worker
  // tests below exercise real public prepare/check/start cursor operations.
  journal.db.exec('BEGIN IMMEDIATE')
  const insert = journal.db.prepare('INSERT INTO prepared VALUES(?,?,?,?)')
  events.forEach((e, ordinal) => insert.run(reviewId, ordinal, e.envelope.expectedEventId, JSON.stringify(prepared(e.envelope))))
  journal.db.prepare('UPDATE reviews SET prepared=?,checked=?,start_checked=? WHERE id=?').run(count, count, count, reviewId)
  journal.db.exec('COMMIT')
  const reviewLease = journal.claimReview(reviewId, randomUUID(), now), key = randomUUID(), digest = hash({ reviewId })
  journal.beginStart(actor.userId, key, digest, reviewId)
  const run = initialRun(f, reviewId, now)
  journal.create(run, actor.userId, key, digest, reviewLease, now)
  journal.release(reviewId, reviewLease, true)
  const lease = journal.claim(run.view.runId, randomUUID(), now)
  return { ...f, journal, run: journal.read(run.view.runId), lease, now, review }
}
export function sample(run, overrides = {}) {
  return { observations: [], receiptsDelta: [], orphanedFromBlock: null, finalizedThrough: null,
    checkpoint: { version: 'bb1-network-observation-cursor-v1', domainSha256: manifest.digest, firstBlock: run.baseline.firstBlock, firstNonce: run.baseline.firstNonce, nextBlock: '2', lastFinalized: null, recent: [] },
    reservedWei: '0', senderFinalizedDeltaWei: '0', pendingNonce: '0', latestNonce: '0', finalityAvailable: true, contamination: false, scanCaughtUp: true, ...overrides }
}
