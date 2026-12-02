import { readerRecoveryOperation, readerRecoveryRequest, readerRecoveryState } from '@blobbus/config/reader-recovery'
import { readerLane } from '@blobbus/config/reader-view'
import { decimal, hash, mutate, mutationOptions, preview, scoped, type OperationsContext } from './operations-common.ts'

export async function readerOperationCommand(action: string | undefined, flags: string[], context: OperationsContext): Promise<unknown | undefined> {
  if (action !== 'rescan' && action !== 'recover-gap') return undefined
  const opts = mutationOptions(flags, ['from-block', 'to-block', 'lane'])
  const laneId = action === 'recover-gap' ? hash.parse(opts.lane) : undefined
  if (action === 'rescan' && opts.lane !== undefined) throw new Error('INVALID_ARGUMENTS')
  if (opts.apply && (opts['from-block'] === undefined || opts['to-block'] === undefined)) throw new Error('INVALID_ARGUMENTS')
  const target = laneId ?? 'finalized-range'
  if (!opts.apply) {
    const state = scoped(context, readerRecoveryState.parse(await context.request('reader/recovery-state')))
    const fromBlock = opts['from-block'] === undefined ? state.deploymentBlock : decimal.parse(opts['from-block'])
    const cap = BigInt(fromBlock) + 9999n
    const toBlock = opts['to-block'] === undefined
      ? String(BigInt(state.finalizedThrough ?? fromBlock) < cap ? BigInt(state.finalizedThrough ?? fromBlock) : cap)
      : decimal.parse(opts['to-block'])
    let blocker = state.haltedReason ?? (state.activeOperationId ? 'RECOVERY_PENDING' : state.finalizedThrough === null ? 'RECOVERY_RANGE_NOT_FINALIZED' : null)
    let lane
    if (laneId) {
      lane = readerLane.parse(await context.request('lanes/' + laneId)); scoped(context, lane.laneKey)
      if (lane.laneId !== laneId) throw new Error('OPERATION_SCOPE_MISMATCH')
      if (lane.readerHalted) blocker = 'READER_HALTED'
      if (lane.conflictAt !== undefined) blocker = 'RECOVERY_CONFLICT_RETAINED'
    }
    const body = readerRecoveryRequest.parse({ appId: context.appId, action: action === 'rescan' ? 'RESCAN' : 'RECOVER_GAP',
      expectedRevision: state.revision, fromBlock, toBlock, ...(laneId ? { laneId } : {}), reason: opts.reason })
    if (BigInt(fromBlock) < BigInt(state.deploymentBlock) || BigInt(toBlock) > BigInt(state.finalizedThrough ?? '0')) blocker = 'RECOVERY_RANGE_NOT_FINALIZED'
    return preview(context, 'reader/' + action, target, body, { state, lane, expectedRevision: state.revision,
      maximumBlocks: 10000, remainingFinalizedThrough: state.finalizedThrough, scanCursorRewrites: 0, acknowledgedCursorRewrites: 0 }, blocker)
  }
  const body = readerRecoveryRequest.parse({ appId: context.appId, action: action === 'rescan' ? 'RESCAN' : 'RECOVER_GAP',
    expectedRevision: opts.expectedRevision, fromBlock: decimal.parse(opts['from-block']), toBlock: decimal.parse(opts['to-block']),
    ...(laneId ? { laneId } : {}), reason: opts.reason })
  return mutate(context, 'reader/' + action, target, 'reader/recoveries', body, opts, readerRecoveryOperation,
    (operation, user) => operation.actorId === user.userId && operation.appId === context.appId && operation.action === body.action &&
      operation.expectedRevision === body.expectedRevision && operation.fromBlock === body.fromBlock && operation.toBlock === body.toBlock &&
      operation.laneId === body.laneId && operation.reason === body.reason && operation.statusUrl === '/bff/v1/reader/operations/' + operation.operationId)
}
