import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import { deriveLaneId } from '@blobbus/protocol'
import { manifest } from '../../../apps/demo-consumer/test/support.mjs'
import { identityOperationCommand } from '../src/operations-identity.ts'

// REQ-OPS-040: control-response fixture tests the offline plan's safety gates.
// Actual fresh-session/CSRF/backend authorization is covered by reader-recovery
// and the policy browser integration suites; this test makes no chain claim.
test('identity plans require drained finalized history and every active account family to be settled', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-identity-plan-')), root = fileURLToPath(new URL('../../../', import.meta.url))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const previous = process.env.BB_OPS_STATE_DIR; process.env.BB_OPS_STATE_DIR = join(directory, 'operator')
  t.after(() => { if (previous === undefined) delete process.env.BB_OPS_STATE_DIR; else process.env.BB_OPS_STATE_DIR = previous; process.exitCode = 0 })
  const next = JSON.parse(await readFile(join(root, 'fixtures/gpu-acceptance/application.json')))
  next.manifestVersion = 2; next.allowedProducerEpochs[0].producerEpoch = '1'
  const newManifest = join(directory, 'next.json'); await writeFile(newManifest, JSON.stringify(next), { mode: 0o600 })
  const lane = manifest.lanes[0], laneId = deriveLaneId(manifest.domain, { ...lane, appId: manifest.appId, producerEpoch: BigInt(lane.producerEpoch) })
  const checkpointId = '0x' + '31'.repeat(32), eventId = '0x' + '32'.repeat(32), payer = '0x' + '24'.repeat(20)
  const actor = { userId: randomUUID(), csrfToken: randomBytes(32).toString('base64url'), role: 'owner', appIds: [manifest.appId], scopes: ['operations:read'] }
  const runtime = { appId: manifest.appId, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, revision: '1',
    intakePaused: true, dispatchPaused: true, queueSize: 0, signedAttempts: '0', unknownAttempts: '0', halt: null }
  const nonce = { appId: manifest.appId, chainId: String(manifest.domain.chainId), payer, accountId: randomUUID(), initialNonce: '0', nextNonce: '1',
    paused: false, otherContextActiveFamilies: false, activeFamilies: [], hasMore: false, budget: null }
  const checkpoint = { checkpointId, laneId, statement: { protocolVersion: 1, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract,
    appId: manifest.appId, streamId: lane.streamId, producer: lane.producer, producerEpoch: String(lane.producerEpoch), lastSequence: '3', lastEventId: eventId, issuedAtMs: '1000' },
    authorization: 'AUTHORIZED', evidenceState: 'SATISFIED', chainState: 'FINALIZED', verifiedThroughSequence: '3', reasonCodes: [], missingPositionRanges: [],
    missingPositionRangesTruncated: false, occurrences: [], occurrencesTruncated: false, requestId: 'identity-fixture' }
  const laneView = { laneId, laneKey: { chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, appId: manifest.appId,
    producer: lane.producer, producerEpoch: String(lane.producerEpoch), streamId: lane.streamId }, readerHalted: false,
    projection: { state: 'CURRENT', observed: { sequence: '3', eventId }, finalized: { sequence: '3', eventId } }, conflicts: [], conflictsTruncated: false,
    latestSatisfiedCheckpoint: { checkpointId, lastSequence: '3' }, subscriptionCursors: [], subscriptionCursorsTruncated: false, requestId: 'identity-fixture' }
  const context = { appId: manifest.appId, origin: 'http://127.0.0.1:3000', profile: 'local-demo', manifest,
    loaded: { directory: root, config: { profile: 'local-demo', application: { schemas: 'packages/config/schemas' }, publisherSender: { payer } } },
    current: async () => actor, command() {}, operation() {}, request: async route => {
      if (route === 'deployment-context') return { ...runtime, manifestSha256: manifest.digest }
      if (route === 'runtime') return runtime
      if (route === 'sender-budget') return { appId: manifest.appId, budget: null }
      if (route === 'attempts') return { appId: manifest.appId, items: [], hasMore: false }
      if (route === 'senders/' + payer + '/nonce') return nonce
      if (route === 'lanes/' + laneId) return laneView
      if (route === 'checkpoints/' + checkpointId) return checkpoint
      assert.fail(route)
    } }
  const plan = await identityOperationCommand('transition-plan', ['--manifest', newManifest, '--dry-run', '--reason', 'Isolated transition test'], context)
  assert.equal(plan.state, 'READY_FOR_OFFLINE_REVIEW'); assert.deepEqual(plan.retiredLanes, [laneId])
  assert.equal(plan.liveActivationAllowed, false); assert.equal(plan.cursorTransferAllowed, false)
  const verify = () => identityOperationCommand('verify-transition', ['--plan', plan.planId], context)
  for (const state of ['PREPARED', 'SIGNED', 'SUBMITTING', 'SUBMITTED', 'INCLUDED']) {
    nonce.activeFamilies = [{ attemptId: randomUUID(), familyId: randomUUID(), payer, nonce: '0', generation: 0, state, txHash: state === 'PREPARED' ? null : eventId, revision: '1', transport: 'CALLDATA' }]
    assert((await verify()).blockers.some(row => row.code === 'ACTIVE_NONCE_FAMILY'), state)
  }
  nonce.activeFamilies = []; nonce.otherContextActiveFamilies = true
  assert((await verify()).blockers.some(row => row.code === 'ACTIVE_NONCE_FAMILY'))
  nonce.otherContextActiveFamilies = false; nonce.hasMore = true
  assert((await verify()).blockers.some(row => row.code === 'ACTIVE_NONCE_FAMILY'))
  nonce.hasMore = false; runtime.signedAttempts = '1'
  assert((await verify()).blockers.some(row => row.code === 'UNRECONCILED_ATTEMPTS'))
  runtime.signedAttempts = '0'; runtime.queueSize = 1
  assert((await verify()).blockers.some(row => row.code === 'ADMITTED_QUEUE_NOT_DRAINED'))
  runtime.queueSize = 0; laneView.projection.observed.sequence = '4'
  assert((await verify()).blockers.some(row => row.code === 'HISTORY_BOUNDARY_UNRESOLVED'))
  laneView.projection.observed.sequence = '3'; checkpoint.evidenceState = 'FINALIZED_UNRESOLVED'
  assert((await verify()).blockers.some(row => row.code === 'HISTORY_BOUNDARY_UNRESOLVED'))
  checkpoint.evidenceState = 'SATISFIED'
  assert.equal((await verify()).state, 'READY_FOR_OFFLINE_REVIEW')
  actor.role = 'viewer'; await assert.rejects(verify(), /SCOPE_DENIED/)
  actor.role = 'owner'; actor.userId = randomUUID(); await assert.rejects(verify(), /SCOPE_DENIED/)
})
