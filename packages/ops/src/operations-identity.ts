import { resolve } from 'node:path'
import { z } from 'zod'
import { readApplication } from '@blobbus/config/files'
import { deriveLaneId } from '@blobbus/protocol'
import { readerCheckpoint, readerLane } from '@blobbus/config/reader-view'
import { recoveryAttempts, runtimeDetails, senderBudgetResponse } from '@blobbus/config/policy-view'
import { nonceView } from '@blobbus/config/publisher-replacement'
import { hash, mutationOptions, options } from './operations-common.ts'
import { fileSha256, localOperator, type LocalOperationsContext } from './operations-local.ts'
import { readPlan, savePlan } from './operations-plans.ts'

const planBody = z.strictObject({
  reason: z.string(), oldManifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  newManifest: z.string(), newManifestSha256: z.string().regex(/^[a-f0-9]{64}$/), schemas: z.string(),
  addedLanes: z.array(hash).min(1), retiredLanes: z.array(hash).min(1),
  checkpointIds: z.record(z.string(), hash.nullable()),
  payer: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
})
async function preconditions(context: LocalOperationsContext, body: z.infer<typeof planBody>) {
  const current = runtimeDetails.parse(await context.request('runtime'))
  if (current.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
  const blockers: { code: string; laneId?: string }[] = []
  if (!current.dispatchPaused || !current.intakePaused) blockers.push({ code: 'RUNTIME_NOT_PAUSED' })
  if (current.halt) blockers.push({ code: current.halt })
  if (current.queueSize !== 0) blockers.push({ code: 'ADMITTED_QUEUE_NOT_DRAINED' })
  if (current.unknownAttempts !== '0' || current.signedAttempts !== '0') blockers.push({ code: 'UNRECONCILED_ATTEMPTS' })
  const budget = senderBudgetResponse.parse(await context.request('sender-budget'))
  const recoverable = recoveryAttempts.parse(await context.request('attempts'))
  if (budget.appId !== context.appId || recoverable.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
  const payer = budget.budget?.payer ?? context.loaded.config.publisherSender?.payer ?? null
  if (!payer || !body.payer) blockers.push({ code: 'SENDER_IDENTITY_REQUIRED' })
  if (payer !== body.payer) blockers.push({ code: 'SENDER_IDENTITY_CHANGED' })
  if (recoverable.items.length || recoverable.hasMore) blockers.push({ code: 'UNRECONCILED_ATTEMPTS' })
  for (const address of new Set([payer, body.payer, ...recoverable.items.map(value => value.payer)].filter((value): value is string => value !== null))) {
    const nonce = nonceView.parse(await context.request('senders/' + address + '/nonce'))
    if (nonce.appId !== context.appId || nonce.payer !== address || nonce.chainId !== String(context.manifest.domain.chainId)) throw new Error('OPERATION_SCOPE_MISMATCH')
    if (nonce.activeFamilies.length || nonce.hasMore || nonce.otherContextActiveFamilies || nonce.paused) blockers.push({ code: 'ACTIVE_NONCE_FAMILY' })
  }
  const boundaries: unknown[] = []
  for (const id of body.retiredLanes) {
    const lane = readerLane.parse(await context.request('lanes/' + id))
    if (lane.laneId !== id || lane.laneKey.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
    const checkpointId = body.checkpointIds[id]
    if (!checkpointId) { blockers.push({ code: 'FINALIZED_CHECKPOINT_REQUIRED', laneId: id }); continue }
    const checkpoint = readerCheckpoint.parse(await context.request('checkpoints/' + checkpointId))
    if (checkpoint.checkpointId !== checkpointId || checkpoint.laneId !== id || checkpoint.statement.appId !== context.appId)
      throw new Error('OPERATION_SCOPE_MISMATCH')
    if (lane.readerHalted || lane.projection.state !== 'CURRENT' || lane.conflictAt !== undefined ||
        checkpoint.authorization !== 'AUTHORIZED' || checkpoint.evidenceState !== 'SATISFIED' || checkpoint.chainState !== 'FINALIZED' ||
        BigInt(checkpoint.verifiedThroughSequence) < BigInt(checkpoint.statement.lastSequence) ||
        lane.projection.observed.sequence !== checkpoint.statement.lastSequence ||
        lane.projection.finalized.sequence !== checkpoint.statement.lastSequence ||
        lane.projection.finalized.eventId !== checkpoint.statement.lastEventId)
      blockers.push({ code: 'HISTORY_BOUNDARY_UNRESOLVED', laneId: id })
    boundaries.push({ laneId: id, checkpointId, lastSequence: checkpoint.statement.lastSequence, lastEventId: checkpoint.statement.lastEventId })
  }
  if (blockers.length) process.exitCode = 5
  return { state: blockers.length ? 'BLOCKED' : 'READY_FOR_OFFLINE_REVIEW', blockers, boundaries,
    historyRewritten: false, cursorTransferAllowed: false, liveActivationAllowed: false }
}
export async function identityOperationCommand(action: string | undefined, flags: string[], context: LocalOperationsContext): Promise<unknown | undefined> {
  if (action !== 'transition-plan' && action !== 'verify-transition') return undefined
  const user = await localOperator(context)
  if (user.role !== 'owner') throw new Error('SCOPE_DENIED')
  if (action === 'verify-transition') {
    const opts = options(flags, ['plan']), plan = await readPlan(context, z.string().parse(opts.plan), 'identity-transition')
    const body = planBody.parse(plan.body)
    if (body.oldManifestSha256 !== context.manifest.digest) throw new Error('MANIFEST_DIGEST_MISMATCH')
    readApplication(body.newManifest, body.newManifestSha256, body.schemas)
    return { planId: plan.planId, appId: context.appId, newManifestSha256: body.newManifestSha256, ...(await preconditions(context, body)) }
  }
  const opts = mutationOptions(flags, ['manifest', 'schemas'])
  if (opts.apply) throw new Error('OFFLINE_TRANSITION_PLAN_ONLY')
  const newManifest = resolve(z.string().min(1).parse(opts.manifest)), newManifestSha256 = fileSha256(newManifest)
  const schemas = opts.schemas === undefined ? resolve(context.loaded.directory, context.loaded.config.application.schemas) : resolve(z.string().parse(opts.schemas))
  const next = readApplication(newManifest, newManifestSha256, schemas), previous = context.manifest
  if (next.appId !== previous.appId || next.domain.chainId !== previous.domain.chainId || next.domain.verifyingContract !== previous.domain.verifyingContract)
    throw new Error('DOMAIN_MISMATCH')
  if (next.manifestVersion <= previous.manifestVersion) throw new Error('MANIFEST_VERSION_NOT_ADVANCED')
  const entries = (manifest: typeof next) => new Map(manifest.lanes.map(lane => [deriveLaneId(manifest.domain,
    { ...lane, appId: manifest.appId, producerEpoch: BigInt(lane.producerEpoch) }), lane]))
  const oldLanes = entries(previous), newLanes = entries(next)
  const addedLanes = [...newLanes.keys()].filter(id => !oldLanes.has(id)), retiredLanes = [...oldLanes.keys()].filter(id => !newLanes.has(id))
  if (!addedLanes.length || !retiredLanes.length) throw new Error('IDENTITY_REPLACEMENT_REQUIRED')
  for (const [id, lane] of newLanes) {
    const old = oldLanes.get(id)
    if (old && JSON.stringify([...old.serviceClasses].sort()) !== JSON.stringify([...lane.serviceClasses].sort())) throw new Error('EXISTING_LANE_PERMISSION_CHANGED')
    if (!old && previous.lanes.some(prior => prior.producer === lane.producer && prior.streamId === lane.streamId && BigInt(prior.producerEpoch) >= BigInt(lane.producerEpoch)))
      throw new Error('PRODUCER_EPOCH_NOT_ADVANCED')
  }
  const checkpointIds: Record<string, string | null> = {}
  for (const id of retiredLanes) {
    const lane = readerLane.parse(await context.request('lanes/' + id))
    if (lane.laneId !== id || lane.laneKey.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
    checkpointIds[id] = lane.latestSatisfiedCheckpoint?.checkpointId ?? null
  }
  const budget = senderBudgetResponse.parse(await context.request('sender-budget'))
  if (budget.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
  const body = planBody.parse({ reason: opts.reason, oldManifestSha256: previous.digest, payer: budget.budget?.payer ?? context.loaded.config.publisherSender?.payer ?? null,
    newManifest, newManifestSha256, schemas, addedLanes, retiredLanes, checkpointIds })
  const review = await preconditions(context, body), plan = await savePlan(context, 'identity-transition', body)
  return { planId: plan.planId, actorId: user.userId, appId: context.appId, dryRun: true, expectedRevision: plan.planId,
    oldManifestSha256: previous.digest, newManifestSha256, addedLanes, retiredLanes, ...review }
}
