import { z } from 'zod'
import { quoteIsFresh } from '@blobbus/chain'
import { bytes32 } from '@blobbus/protocol'
import { attemptView } from '@blobbus/config/policy-view'
import { nonceView, replacementOperation, replacementRequest } from '@blobbus/config/publisher-replacement'
import { currentActor, decimal, hash, mutate, mutationOptions, options, preview, scoped } from './operations-common.ts'
import { localOperator, operationSources, type LocalOperationsContext } from './operations-local.ts'
import { readPlan, savePlan } from './operations-plans.ts'

const address = z.string().regex(/^0x[0-9a-f]{40}$/)
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/).transform(value => BigInt(value))
const header = z.object({ number: quantity, hash, baseFeePerGas: quantity, gasLimit: quantity })
const proposalSchema = z.strictObject({
  sourceAttemptId: z.uuid(), request: replacementRequest.omit({ planSha256: true }),
  immutable: z.strictObject({ chainId: decimal, registry: address, payer: address, nonce: decimal, familyId: z.uuid(), batchId: z.uuid().nullable(), transport: z.enum(['CALLDATA', 'BLOB']), gasLimit: decimal }),
  bumpBasisPoints: z.literal(10000), blocker: z.string().nullable(), observation: z.unknown(),
})
async function databaseNonce(context: LocalOperationsContext, payer: string) {
  const current = nonceView.parse(await context.request('senders/' + payer + '/nonce'))
  scoped(context, current)
  if (current.payer !== payer || current.chainId !== String(context.manifest.domain.chainId)) throw new Error('OPERATION_SCOPE_MISMATCH')
  return current
}
async function chainObservation(context: LocalOperationsContext, payer: string) {
  const { source, deploymentSha256 } = await operationSources(context)
  const latest = header.parse(await source.rpc('eth_getBlockByNumber', ['latest', false]))
  const at = { blockHash: latest.hash, requireCanonical: true }, block = '0x' + latest.number.toString(16)
  const [canonical, pending, balance, rawHistory, rawClient] = await Promise.all([
    source.rpc('eth_getTransactionCount', [payer, at]), source.rpc('eth_getTransactionCount', [payer, 'pending']),
    source.rpc('eth_getBalance', [payer, at]), source.rpc('eth_feeHistory', ['0x1', block, []]), source.rpc('web3_clientVersion', []),
  ])
  const history = z.object({ oldestBlock: quantity, baseFeePerBlobGas: z.tuple([quantity, quantity]) }).parse(rawHistory)
  if (history.oldestBlock !== latest.number || !await quoteIsFresh(source.rpc, { number: latest.number, hash: bytes32(latest.hash) })) throw new Error('STALE_QUOTE')
  const latestNonce = quantity.parse(canonical), pendingNonce = quantity.parse(pending)
  if (pendingNonce < latestNonce) throw new Error('RPC_CONTRADICTION')
  return { state: 'OBSERVED' as const, sourceId: source.sourceId, deploymentSha256, observedAt: new Date().toISOString(),
    head: { number: String(latest.number), hash: latest.hash }, canonicalNonce: String(latestNonce), pendingNonce: String(pendingNonce),
    balanceWei: String(quantity.parse(balance)), executionBaseFeeWei: String(latest.baseFeePerGas), blobBaseFeeWei: String(history.baseFeePerBlobGas[1]),
    gasLimit: String(latest.gasLimit), clientVersion: z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/).parse(rawClient) }
}

export async function publisherOperationCommand(resource: string | undefined, action: string | undefined, flags: string[], context: LocalOperationsContext): Promise<unknown | undefined> {
  if (resource === 'nonce' && action === 'inspect') {
    const opts = options(flags, ['publisher']), payer = address.parse(opts.publisher)
    await localOperator(context)
    const database = await databaseNonce(context, payer)
    if (context.loaded.config.chain.mode === 'fixture') {
      process.exitCode = 5
      return { state: 'PARTIAL', appId: context.appId, database, chain: { state: 'NOT_CONFIGURED' }, mutationAllowed: false }
    }
    const chain = await chainObservation(context, payer)
    const contradictory = BigInt(chain.canonicalNonce) > BigInt(database.nextNonce) || BigInt(chain.canonicalNonce) < BigInt(database.initialNonce)
    if (database.hasMore || database.otherContextActiveFamilies || database.paused || contradictory) process.exitCode = 5
    return { state: contradictory || database.otherContextActiveFamilies ? 'NONCE_RECONCILIATION_REQUIRED' : database.hasMore ? 'INCOMPLETE' : 'OBSERVED', appId: context.appId, database, chain,
      mutationAllowed: false, automaticNonceResetAllowed: false }
  }
  if (resource !== 'attempts' || !['replacement-plan', 'replacement-apply', 'replace'].includes(action ?? '')) return undefined
  const user = await localOperator(context)
  if (!['owner', 'operator'].includes(user.role)) throw new Error('SCOPE_DENIED')
  if (action === 'replacement-plan') {
    const opts = mutationOptions(flags, ['id'])
    if (opts.apply) throw new Error('REPLACEMENT_PLAN_REQUIRES_DRY_RUN')
    const id = z.uuid().parse(opts.id), attempt = scoped(context, attemptView.parse(await context.request('attempts/' + id)))
    if (attempt.attemptId !== id) throw new Error('OPERATION_SCOPE_MISMATCH')
    const database = await databaseNonce(context, attempt.payer), budget = database.budget
    if (!budget || !attempt.txHash) return preview(context, 'attempt/replacement', id, {}, { attempt, database }, 'VERIFIED_SENDER_BUDGET_REQUIRED')
    const chain = await chainObservation(context, attempt.payer)
    const bump = (value: string) => BigInt(value) === 0n ? 1n : BigInt(value) * 2n
    const tip = bump(attempt.maxPriorityFeePerGas), gasCandidate = bump(attempt.maxFeePerGas), gasMarket = 2n * BigInt(chain.executionBaseFeeWei) + tip
    const maxFee = gasCandidate > gasMarket ? gasCandidate : gasMarket
    const blobCandidate = bump(attempt.maxFeePerBlobGas), blobMarket = 2n * BigInt(chain.blobBaseFeeWei)
    const blobFee = attempt.transport === 'BLOB' ? blobCandidate > blobMarket ? blobCandidate : blobMarket : 0n
    const gasLimit = BigInt(attempt.gasLimit), upper = gasLimit * maxFee + (attempt.transport === 'BLOB' ? 131072n * blobFee : 0n)
    const previous = gasLimit * BigInt(attempt.maxFeePerGas) + (attempt.transport === 'BLOB' ? 131072n * BigInt(attempt.maxFeePerBlobGas) : 0n)
    const caps = budget.limits, deployment = budget.deployment
    const blocker = attempt.state !== 'SUBMITTED' || attempt.resolution !== 'OPEN' ? 'REPLACEMENT_STALE'
      : database.paused ? 'ACCOUNT_HALTED'
      : database.otherContextActiveFamilies ? 'NONCE_RECONCILIATION_REQUIRED'
      : database.hasMore ? 'INCOMPLETE_NONCE_HISTORY'
      : BigInt(chain.canonicalNonce) !== BigInt(attempt.nonce) ? 'NONCE_RECONCILIATION_REQUIRED'
      : !chain.clientVersion.startsWith('Geth/') ? 'REPLACEMENT_CLIENT_POLICY_UNQUALIFIED'
      : gasLimit > BigInt(chain.gasLimit) || gasLimit > BigInt(caps.maxGasLimit) || gasLimit > BigInt(deployment.maxGasLimit) ? 'GAS_CAP'
      : maxFee > BigInt(caps.maxFeePerGas) || tip > BigInt(caps.maxPriorityFeePerGas) || blobFee > BigInt(caps.maxFeePerBlobGas) ||
        maxFee > BigInt(deployment.maxFeePerGas) || tip > BigInt(deployment.maxPriorityFeePerGas) || blobFee > BigInt(deployment.maxFeePerBlobGas) ? 'FEE_CAP'
      : upper > BigInt(chain.balanceWei) ? 'INSUFFICIENT_BALANCE'
      : budget.overcommitted || upper - previous > BigInt(budget.remainingWei) ? 'BUDGET_EXHAUSTED' : null
    const proposal = proposalSchema.parse({ sourceAttemptId: id, blocker, bumpBasisPoints: 10000,
      immutable: { chainId: attempt.chainId, registry: attempt.registry, payer: attempt.payer, nonce: attempt.nonce, familyId: attempt.familyId, batchId: attempt.batchId, transport: attempt.transport, gasLimit: attempt.gasLimit },
      observation: { chain, previousUpperWei: String(previous), additionalReservedWei: String(upper - previous), budget },
      request: { appId: context.appId, expectedRevision: attempt.revision, expectedTxHash: attempt.txHash, budgetRevision: budget.ledgerRevision,
        policyVersion: budget.version, maximumTotalWei: String(upper), quoteHead: chain.head, validUntil: new Date(Date.now() + 300000).toISOString(),
        maxFeePerGas: String(maxFee), maxPriorityFeePerGas: String(tip), maxFeePerBlobGas: String(blobFee), reason: opts.reason },
    })
    const saved = await savePlan(context, 'attempt-replacement', proposal)
    return { ...await preview(context, 'attempt/replacement', id, { ...proposal.request, planSha256: saved.planId }, proposal, blocker), planId: saved.planId }
  }
  const opts = mutationOptions(flags, ['plan'])
  if (!opts.apply) throw new Error('REPLACEMENT_APPLY_REQUIRED')
  const saved = await readPlan(context, z.string().parse(opts.plan), 'attempt-replacement'), proposal = proposalSchema.parse(saved.body)
  if (proposal.blocker) throw new Error(proposal.blocker)
  if (opts.expectedRevision !== proposal.request.expectedRevision) throw new Error('REVISION_CONFLICT')
  if (opts.reason !== proposal.request.reason) throw new Error('PLAN_REASON_MISMATCH')
  const body = replacementRequest.parse({ ...proposal.request, planSha256: saved.planId })
  // The backend rechecks expiry, canonical head, source attempt, fee/budget caps
  // and sender fence. This caller cannot submit arbitrary signed bytes.
  await currentActor(context)
  return mutate(context, 'attempt/replacement', proposal.sourceAttemptId, 'attempts/' + proposal.sourceAttemptId + '/replacements', body, opts, replacementOperation,
    (op, actor) => op.actorId === actor.userId && op.appId === context.appId && op.sourceAttemptId === proposal.sourceAttemptId && op.familyId === proposal.immutable.familyId &&
      op.expectedRevision === body.expectedRevision && op.planSha256 === saved.planId && op.reason === opts.reason && op.statusUrl === '/bff/v1/attempts/replacements/' + op.operationId)
}
