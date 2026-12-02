import { z } from 'zod'
import { readerRecoveryOperation } from '@blobbus/config/reader-recovery'
import { replacementOperation } from '@blobbus/config/publisher-replacement'
import {
  activePolicyView, attemptView, flushOperation, policyOperation, policyRequests, policyView,
  reconcileOperation, recoveryAttempts, runtimeDetails, runtimeOperation, runtimeRequest,
  runtimeTarget,
} from '@blobbus/config/policy-view'
import {
  deliveryReplayOperation, eventSearchPage, readerCheckpoint, readerLane, readerPublication,
  retrievalIssues, retrievalRetryOperation, retrievalRetryRequest,
} from '@blobbus/config/reader-view'
import {
  artifact, currentActor, decimal, hash, identifier, mutate, mutationOptions, options,
  preview, scoped, type OperationsContext,
} from './operations-common.ts'

const uuid = z.uuid().transform(v => v.toLowerCase())
const address = z.string().regex(/^0x[0-9a-f]{40}$/)
const code = (error: unknown) => error instanceof Error && /^[A-Z][A-Z_]{1,79}$/.test(error.message) ? error.message : 'SERVICE_UNAVAILABLE'
const deployment = z.object({
  appId: hash, chainId: decimal, registry: address, manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  canonicalitySource: z.enum(['CONFIGURED_READER_RPC', 'NOT_CONFIGURED']),
  rpcSourceId: z.string().nullable(), readerConfigured: z.boolean(), publisherConfigured: z.boolean(),
})
const lookupRoutes = {
  delivery: ['delivery-operations', deliveryReplayOperation],
  runtime: ['runtime/operations', runtimeOperation],
  attempt: ['attempts/operations', reconcileOperation],
  retrieval: ['retrieval-operations', retrievalRetryOperation],
  policy: ['policy-operations', policyOperation],
  scheduler: ['scheduler/operations', flushOperation],
  reader: ['reader/operations', readerRecoveryOperation],
  replacement: ['attempts/replacements', replacementOperation],
} as const

async function operationLookup(context: OperationsContext, flags: string[]) {
  const opts = options(flags, ['id', 'kind'])
  const id = uuid.parse(opts.id)
  const kinds = opts.kind === undefined ? Object.keys(lookupRoutes) : [z.enum(['delivery', 'runtime', 'attempt', 'retrieval', 'policy', 'scheduler', 'reader', 'replacement']).parse(opts.kind)]
  let denied = false
  let unavailable = false
  for (const kind of kinds) {
    const [route, schema] = lookupRoutes[kind as keyof typeof lookupRoutes]
    try {
      const operation = schema.parse(await context.request(route + '/' + id))
      if (operation.operationId !== id || operation.statusUrl !== '/bff/v1/' + route + '/' + id ||
          ('appId' in operation && operation.appId !== context.appId)) throw new Error('OPERATION_SCOPE_MISMATCH')
      return operation
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'httpStatus' in error ? error.httpStatus : undefined
      if (status === 403) denied = true
      else if (status === 503 && opts.kind === undefined) unavailable = true
      else if (status !== 404) throw error
    }
  }
  throw new Error(denied ? 'SCOPE_DENIED' : unavailable ? 'OPERATION_SERVICE_UNAVAILABLE' : 'OPERATION_NOT_FOUND')
}
async function observe<T>(context: OperationsContext, route: string, schema: z.ZodType<T>) {
  try { return { state: 'OBSERVED' as const, data: schema.parse(await context.request(route)) } }
  catch (error) { return { state: 'UNAVAILABLE' as const, code: code(error) } }
}
async function status(context: OperationsContext) {
  await currentActor(context)
  const identity = deployment.parse(await context.request('deployment-context'))
  scoped(context, identity)
  const [runtime, retrieval] = await Promise.all([
    observe(context, 'runtime', runtimeDetails), observe(context, 'retrieval-issues', retrievalIssues),
  ])
  if (runtime.data) scoped(context, runtime.data)
  if (retrieval.data) scoped(context, retrieval.data)
  if (runtime.state === 'UNAVAILABLE' || retrieval.state === 'UNAVAILABLE') process.exitCode = 4
  else if (runtime.data.halt) process.exitCode = 5
  return {
    state: runtime.state === 'UNAVAILABLE' || retrieval.state === 'UNAVAILABLE' ? 'PARTIAL' : runtime.data.halt ? 'HALTED' : 'OBSERVED',
    observedAt: new Date().toISOString(), profile: context.profile, deployment: identity, runtime,
    reader: retrieval.data ? { state: 'OBSERVED', retrievalIssues: retrieval.data.items, hasMore: retrieval.data.hasMore } : retrieval,
  }
}
async function attempt(context: OperationsContext, id: string) {
  const value = attemptView.parse(await context.request('attempts/' + id))
  scoped(context, value)
  if (value.attemptId !== id) throw new Error('OPERATION_SCOPE_MISMATCH')
  return value
}
async function lane(context: OperationsContext, id: string) {
  const value = readerLane.parse(await context.request('lanes/' + id))
  scoped(context, value.laneKey)
  if (value.laneId !== id) throw new Error('OPERATION_SCOPE_MISMATCH')
  return value
}
async function publication(context: OperationsContext, id: string) {
  const value = readerPublication.parse(await context.request('publications/' + id))
  scoped(context, value)
  if (value.publicationId !== id) throw new Error('OPERATION_SCOPE_MISMATCH')
  return value
}

export async function remoteOperationCommand(resource: string | undefined, action: string | undefined, flags: string[], context: OperationsContext): Promise<unknown | undefined> {
  if (resource === 'operation' && action === 'get') return operationLookup(context, flags)
  if (resource === 'status' && action === undefined) { options(flags, []); return status(context) }
  if (resource === 'diagnostics' && action === 'export') {
    const opts = options(flags, ['incident', 'output'], ['redacted'])
    const incidentId = identifier.parse(opts.incident)
    if (!opts.redacted) throw new Error('REDACTION_REQUIRED')
    const observation = await status(context)
    const attempts = await observe(context, 'attempts', recoveryAttempts)
    if (attempts.data) scoped(context, attempts.data)
    // DTO projections contain hashes, state and public account addresses only.
    // Never include the session, raw tx, endpoint URL, private config or payload.
    return artifact({ format: 'blobbus-diagnostics-v1', incidentId, redacted: true, ...observation, attempts }, opts.output)
  }
  if (resource === 'runtime' && (action === 'pause' || action === 'resume')) {
    const opts = mutationOptions(flags, ['target'])
    const target = runtimeTarget.parse(opts.target)
    if (!opts.apply) {
      const head = runtimeDetails.parse(await context.request('runtime')); scoped(context, head)
      const body = runtimeRequest.parse({ appId: context.appId, expectedRevision: head.revision, target, reason: opts.reason })
      return preview(context, 'runtime/' + action, target, body, head, action === 'resume' ? head.halt : null)
    }
    const body = runtimeRequest.parse({ appId: context.appId, expectedRevision: opts.expectedRevision, target, reason: opts.reason })
    return mutate(context, 'runtime/' + action, target, 'runtime/' + action, body, opts, runtimeOperation,
      (op, user) => op.appId === context.appId && op.actorId === user.userId && op.action === action && op.target === target && op.expectedRevision === body.expectedRevision && op.reason === body.reason && op.statusUrl === '/bff/v1/runtime/operations/' + op.operationId)
  }
  if (resource === 'attempts' && action === 'inspect') {
    const opts = options(flags, ['id'])
    return attempt(context, uuid.parse(opts.id))
  }
  if (resource === 'attempts' && action === 'reconcile') {
    const opts = mutationOptions(flags, ['id']), id = uuid.parse(opts.id)
    if (!opts.apply) {
      const head = await attempt(context, id)
      return preview(context, 'attempt/reconcile', id, { appId: context.appId, expectedRevision: head.revision, reason: opts.reason }, head,
        ['UNKNOWN', 'SUBMITTED'].includes(head.state) ? null : 'ATTEMPT_NOT_RECOVERABLE')
    }
    const body = { appId: context.appId, expectedRevision: opts.expectedRevision!, reason: opts.reason }
    return mutate(context, 'attempt/reconcile', id, 'attempts/' + id + '/reconcile', body, opts, reconcileOperation,
      (op, user) => op.appId === context.appId && op.actorId === user.userId && op.attemptId === id && op.expectedRevision === body.expectedRevision && op.reason === body.reason && op.statusUrl === '/bff/v1/attempts/operations/' + op.operationId)
  }
  if (resource === 'lanes' && action === 'inspect') {
    const opts = options(flags, ['lane']); return lane(context, hash.parse(opts.lane))
  }
  if (resource === 'checkpoints' && action === 'verify') {
    const opts = options(flags, ['lane', 'checkpoint']), id = hash.parse(opts.checkpoint), laneId = hash.parse(opts.lane)
    const checkpoint = readerCheckpoint.parse(await context.request('checkpoints/' + id)); scoped(context, checkpoint.statement)
    if (checkpoint.checkpointId !== id || checkpoint.laneId !== laneId) throw new Error('OPERATION_SCOPE_MISMATCH')
    const head = await lane(context, laneId)
    const verified = checkpoint.authorization === 'AUTHORIZED' && checkpoint.evidenceState === 'SATISFIED' &&
      checkpoint.chainState === 'FINALIZED' && !head.readerHalted && head.projection.state === 'CURRENT' &&
      BigInt(checkpoint.verifiedThroughSequence) >= BigInt(checkpoint.statement.lastSequence) &&
      BigInt(head.projection.finalized.sequence) >= BigInt(checkpoint.statement.lastSequence) &&
      (head.conflictAt === undefined || BigInt(head.conflictAt) > BigInt(checkpoint.statement.lastSequence))
    if (!verified) process.exitCode = 5
    return { state: verified ? 'VERIFIED_PREFIX' : 'UNRESOLVED', assurance: 'PRODUCER_SIGNED_PREFIX', checkpoint, lane: head }
  }
  if (resource === 'conflicts' && action === 'inspect') {
    const opts = options(flags, ['lane', 'sequence']), id = hash.parse(opts.lane), sequence = decimal.parse(opts.sequence)
    const head = await lane(context, id)
    const conflicts = head.conflicts.filter(row => row.sequence === sequence)
    const page = eventSearchPage.parse(await context.request('events?' + new URLSearchParams({ laneId: id, sequenceFrom: sequence, sequenceTo: sequence, verification: 'CONFLICT', limit: '20' })))
    for (const item of page.items) scoped(context, item)
    return { appId: context.appId, laneId: id, sequence, conflicts, candidates: page,
      complete: !head.conflictsTruncated && !page.hasMore, selectionAllowed: false, cursorAdvanceAllowed: false }
  }
  if (resource === 'conflicts' && action === 'export') {
    const opts = options(flags, ['incident', 'output'], ['redacted'])
    const incidentId = identifier.parse(opts.incident)
    if (!opts.redacted) throw new Error('REDACTION_REQUIRED')
    const user = await currentActor(context)
    if (user.role !== 'owner') throw new Error('SCOPE_DENIED')
    const pages: z.infer<typeof eventSearchPage>[] = []
    let cursor: string | undefined
    do {
      const query = new URLSearchParams({ verification: 'CONFLICT', limit: '50', ...(cursor ? { cursor } : {}) })
      const page = eventSearchPage.parse(await context.request('events?' + query)); pages.push(page)
      for (const item of page.items) scoped(context, item)
      cursor = page.nextCursor
    } while (cursor && pages.length < 20)
    if (cursor) process.exitCode = 5
    return artifact({ format: 'blobbus-conflict-evidence-v1', appId: context.appId, incidentId, redacted: true,
      complete: !cursor, pages, nextCursor: cursor, selectionAllowed: false }, opts.output)
  }
  if (resource === 'archive' && action === 'inspect') {
    const opts = options(flags, ['publication']); return publication(context, uuid.parse(opts.publication))
  }
  if (resource === 'archive' && action === 'recover') {
    const opts = mutationOptions(flags, ['publication', 'source']), id = uuid.parse(opts.publication)
    const selected = retrievalRetryRequest.parse({ source: opts.source, reason: opts.reason })
    if (!opts.apply) {
      const head = await publication(context, id)
      const eligible = head.directCall && head.chainState !== 'ORPHANED' &&
        ['CORRUPT', 'UNAVAILABLE'].includes(head.availability) && head.retrieval &&
        (!selected.source || head.retrySources?.includes(selected.source))
      return preview(context, 'archive/recover', id, { ...selected, expectedGeneration: head.retrieval?.generation }, head,
        eligible ? null : 'RETRIEVAL_NOT_ELIGIBLE')
    }
    const body = retrievalRetryRequest.parse({ ...selected, expectedGeneration: opts.expectedRevision })
    return mutate(context, 'archive/recover', id, 'publications/' + id + '/retrieval-retries', body, opts, retrievalRetryOperation,
      (op, user) => op.appId === context.appId && op.actorId === user.userId && op.publicationId === id && op.reason === body.reason && op.source === body.source && op.expectedGeneration === body.expectedGeneration && op.statusUrl === '/bff/v1/retrieval-operations/' + op.operationId)
  }
  if (resource === 'config' && action === 'transition') {
    const opts = mutationOptions(flags, ['plan'])
    const version = z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(z.int().max(2147483647)).parse(opts.plan)
    const planned = policyView.parse(await context.request('policy-versions/' + version)); scoped(context, planned)
    const current = activePolicyView.parse(await context.request('policy-versions/current')); scoped(context, current)
    const body = policyRequests.activate.parse({ appId: context.appId, reason: opts.reason,
      expectedRevision: opts.apply ? opts.expectedRevision : planned.revision, expectedActiveVersion: planned.baseVersion })
    if (!opts.apply) return preview(context, 'config/transition', String(version), body, { plan: planned, active: current },
      planned.state !== 'VALIDATED' ? 'POLICY_NOT_VALIDATED' : planned.baseVersion !== current.version ? 'ACTIVE_POLICY_CHANGED' : null)
    return mutate(context, 'config/transition', String(version), 'policy-versions/' + version + '/activate', body, opts, policyOperation,
      (op, user) => op.actorId === user.userId && op.action === 'activate' && op.version === version && op.statusUrl === '/bff/v1/policy-operations/' + op.operationId)
  }
  if (resource === 'credentials' && action === 'revoke') {
    const opts = mutationOptions(flags, ['key-id']), id = uuid.parse(opts['key-id'])
    const metadata = z.object({ keyId: uuid, revision: z.string().regex(/^[1-9][0-9]*$/), appIds: z.array(hash), revokedAt: z.string().optional() })
    const pageSchema = z.object({ items: z.array(metadata), hasMore: z.boolean(), nextCursor: z.string().optional() })
    if (!opts.apply) {
      let cursor: string | undefined, found: z.infer<typeof metadata> | undefined
      for (let count = 0; count < 500 && !found; count++) {
        const query = new URLSearchParams({ limit: '200', ...(cursor ? { cursor } : {}) })
        const page = pageSchema.parse(await context.request('control/api-keys?' + query))
        found = page.items.find(key => key.keyId === id); cursor = page.nextCursor
        if (!cursor) break
      }
      if (!found) throw new Error('API_KEY_NOT_FOUND')
      if (!found.appIds.includes(context.appId)) throw new Error('SCOPE_DENIED')
      return preview(context, 'credentials/revoke', id, { expectedRevision: found.revision, reason: opts.reason }, found)
    }
    const user = await currentActor(context)
    const body = { expectedRevision: opts.expectedRevision, reason: opts.reason }
    const { commandIdentity } = await import('./operations-common.ts')
    const command = commandIdentity(context, user, 'credentials/revoke', id, body); context.command(command.commandDigest)
    const receipt = z.object({ operationId: uuid, key: metadata }).parse(await context.request('control/api-keys/' + id + '/revoke', body, { 'idempotency-key': command.key, 'x-csrf-token': user.csrfToken }))
    if (receipt.key.keyId !== id || !receipt.key.revokedAt || !receipt.key.appIds.includes(context.appId)) throw new Error('OUTCOME_UNKNOWN')
    context.operation(receipt.operationId)
    return { status: 'SUCCEEDED', action: 'REVOKE_CREDENTIAL', actorId: user.userId, appId: context.appId, commandDigest: command.commandDigest, ...receipt }
  }
  return undefined
}
