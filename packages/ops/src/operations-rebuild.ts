import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { localMigrationPool } from '@blobbus/db/local-migration'
import { verifyStoreClient } from '@blobbus/db/migrations'
import { readBounded } from '@blobbus/config/files'
import { parseExactJson } from '@blobbus/config'
import { Failure } from './failure.ts'
import { currentActor, commandIdentity, decimal, hash, mutationOptions, options, artifact } from './operations-common.ts'
import { localOperator, operationSources, type LocalOperationsContext } from './operations-local.ts'
import { canonical, readPlan, savePlan } from './operations-plans.ts'
import { canonicalRestoreTarget, sha256, targetExists, targetInventory } from './operations-target.ts'
import { createReaderRebuild, endpointPin, readRebuildReceipt } from './reader-rebuild.ts'
import { readerRebuildInput } from './reader-rebuild-input.ts'
import { indexScope, writeReaderIndex, type IndexScope } from './reader-index.ts'
import { compareReaderIndexes } from './reader-index-diff.ts'
import { checkpointSet } from './recovery-reader-evidence.ts'
import { storage, verifyRoleFile } from './storage.ts'

const path = z.string().min(1).max(4096).refine(value => !value.includes('\0'))
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/).transform(value => BigInt(value).toString())
const block = z.object({ number: quantity, hash })
const bodySchema = z.strictObject({ target: path, input: readerRebuildInput, endpointPins: z.strictObject({ execution: sha256, beacon: sha256 }) })
type PlanBody = z.infer<typeof bodySchema>

async function planInput(context: LocalOperationsContext, targetHash: string | undefined, from?: string, to?: string, archive?: string, checkpoints?: string): Promise<Omit<PlanBody, 'target'>> {
  const { source } = await operationSources(context), { config, directory } = context.loaded
  if (config.chain.mode === 'fixture') throw new Failure(5, 'LIVE_CHAIN_REQUIRED')
  const final = z.object({ version: z.literal('electra'), execution_optimistic: z.literal(false), finalized: z.literal(true), data: z.object({ message: z.object({ body: z.object({
    execution_payload: z.object({ block_number: decimal, block_hash: hash }) }) }) }) }).parse(await source.beacon('/eth/v2/beacon/blocks/finalized')).data.message.body.execution_payload
  const observed = block.parse(await source.rpc('eth_getBlockByNumber', ['0x' + BigInt(final.block_number).toString(16), false]))
  if (observed.hash !== final.block_hash || observed.number !== final.block_number) throw new Error('FINALITY_SOURCE_MISMATCH')
  const target = targetHash ? block.parse(await source.rpc('eth_getBlockByHash', [hash.parse(targetHash), false]))
    : block.parse(await source.rpc('eth_getBlockByNumber', ['0x' + BigInt(to ?? final.block_number).toString(16), false]))
  const canonicalBlock = block.parse(await source.rpc('eth_getBlockByNumber', ['0x' + BigInt(target.number).toString(16), false]))
  if (target.hash !== canonicalBlock.hash || (targetHash && target.hash !== targetHash) || BigInt(target.number) > BigInt(final.block_number)) throw new Error('FINALIZED_HISTORY_CONFLICT')
  const first = from ?? source.firstScanBlock
  if (BigInt(first) < BigInt(source.firstScanBlock) || BigInt(first) > BigInt(target.number)) throw new Error('INVALID_BLOCK_RANGE')
  const scope = indexScope.parse({ appId: context.appId, applicationSha256: context.manifest.digest, chainId: String(context.manifest.domain.chainId),
    registry: context.manifest.domain.verifyingContract, genesisHash: source.genesisHash, firstBlock: first, throughBlock: target.number, finalizedHash: target.hash })
  let requestedCheckpoints: { checkpointId: string; laneId: string }[] = []
  if (checkpoints) {
    const set = checkpointSet.parse(parseExactJson(readBounded(checkpoints, 1048576), 1048576))
    if (set.applicationSha256 !== context.manifest.digest) throw new Error('MANIFEST_DIGEST_MISMATCH')
    requestedCheckpoints = set.checkpoints
  }
  const archiveDirectory = archive ? resolve(archive) : undefined
  const input = readerRebuildInput.parse({ scope, manifestFile: resolve(directory, config.application.manifest), schemas: resolve(directory, config.application.schemas),
    deploymentFile: resolve(directory, config.chain.deployment), deploymentSha256: config.chain.sha256,
    executionUrlFile: resolve(directory, config.chain.executionUrlFile), beaconUrlFile: resolve(directory, config.chain.beaconUrlFile), sourceId: source.sourceId,
    ...(archiveDirectory ? { archiveDirectory, archiveInventorySha256: (await targetInventory(archiveDirectory)).sha256 } : {}), requestedCheckpoints, deadlineMs: 14400000 })
  const execution = await endpointPin(input.executionUrlFile), beacon = await endpointPin(input.beaconUrlFile)
  return { input, endpointPins: { execution: execution.sha256, beacon: beacon.sha256 } }
}

async function currentIndex(context: LocalOperationsContext, scope: IndexScope, path: string) {
  await localOperator(context)
  if (scope.applicationSha256 !== context.manifest.digest) throw new Error('MANIFEST_DIGEST_MISMATCH')
  const file = process.env.BB_READER_DB_URL_FILE ?? await verifyRoleFile(storage(context.loaded.config.profile), 'reader')
  await endpointPin(file)
  const pool = localMigrationPool(file, !['local-demo', 'ci'].includes(context.profile), process.env.BB_STORAGE_TLS_CA_FILE)
  try {
    const client = await pool.connect()
    let contextId: string
    try {
      await client.query('BEGIN READ ONLY')
      const identity = (await client.query(`SELECT rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,
        pg_has_role(oid,'bb_migrator','MEMBER') AS owner_member,pg_has_role(oid,'bb_reader','MEMBER') AS runtime_member FROM pg_roles WHERE rolname=session_user`)).rows[0]
      if (!identity || identity.rolsuper || identity.rolcreaterole || identity.rolcreatedb || identity.rolbypassrls || identity.owner_member || !identity.runtime_member) throw new Error('RUNTIME_CREDENTIAL_REQUIRED')
      await verifyStoreClient(client, 'reader')
      const contexts = await client.query(`SELECT x.id FROM reader.contexts x JOIN reader.scan_cursors s ON s.context_id=x.id
        WHERE x.chain_id=$1 AND x.registry=decode($2,'hex') AND x.app_id=decode($3,'hex') AND s.manifest_digest=decode($4,'hex')
        AND x.deployment_start_block<=$5 ORDER BY x.deployment_start_block`, [scope.chainId,scope.registry.slice(2),scope.appId.slice(2),scope.applicationSha256,scope.firstBlock])
      if (contexts.rows.length !== 1) throw new Error('READER_CONTEXT_AMBIGUOUS')
      contextId = contexts.rows[0].id
    } finally { await client.query('ROLLBACK').catch(() => {}); client.release() }
    return await writeReaderIndex(pool, contextId, context.manifest, scope, path)
  } finally { await pool.end() }
}

async function compare(context: LocalOperationsContext, flags: string[]) {
  const opts = options(flags, ['left', 'right', 'output']), leftName = path.parse(opts.left), rightName = path.parse(opts.right)
  if (leftName === 'current' && rightName === 'current') throw new Error('INDEPENDENT_READER_REQUIRED')
  await localOperator(context)
  const temporary = await mkdtemp(join(tmpdir(), 'bb-reader-compare-'))
  try {
    const sealed = async (value: string) => {
      const target = await canonicalRestoreTarget(value), receipt = await readRebuildReceipt(context, target)
      if (receipt.resultState === 'FAILED') throw new Error('REBUILD_INDEX_UNAVAILABLE')
      return { target, receipt, path: join(target, 'postgres', 'reader-index.jsonl') }
    }
    const left = leftName === 'current' ? undefined : await sealed(leftName), right = rightName === 'current' ? undefined : await sealed(rightName)
    const scope = (left ?? right)!.receipt.scope
    const leftPath = left?.path ?? join(temporary, 'left.jsonl'), rightPath = right?.path ?? join(temporary, 'right.jsonl')
    if (!left) await currentIndex(context, scope, leftPath)
    if (!right) await currentIndex(context, scope, rightPath)
    const comparison = await compareReaderIndexes(leftPath, rightPath, opts.output === undefined ? undefined : path.parse(opts.output))
    if (comparison.state !== 'MATCH') process.exitCode = 5
    const result = { state: comparison.state, scope, assurance: 'CANONICAL_IDENTITIES_AND_OCCURRENCES',
      left: { namespace: left?.target ?? 'current', sha256: comparison.left.sha256, records: comparison.left.records, counts: comparison.left.counts },
      right: { namespace: right?.target ?? 'current', sha256: comparison.right.sha256, records: comparison.right.records, counts: comparison.right.counts },
      differences: comparison.differences,
      signedPrefixCompletenessAssessed: false, consumerCursorsCompared: false, liveActivationAllowed: false }
    if (left) await readRebuildReceipt(context, left.target)
    if (right) await readRebuildReceipt(context, right.target)
    return result
  } finally { await rm(temporary, { recursive: true, force: true }) }
}

export async function rebuildOperationCommand(resource: string | undefined, action: string | undefined, flags: string[], context: LocalOperationsContext): Promise<unknown | undefined> {
  if (resource === 'operation' && action === 'get' && (flags.includes('--kind=reader-rebuild') || flags.some((value, index) => value === '--kind' && flags[index + 1] === 'reader-rebuild'))) {
    const opts = options(flags, ['id', 'target', 'kind'])
    await localOperator(context)
    const receipt = await readRebuildReceipt(context, await canonicalRestoreTarget(path.parse(opts.target)))
    if (receipt.operationId !== z.uuid().parse(opts.id)) throw new Error('OPERATION_NOT_FOUND')
    context.operation(receipt.operationId); return receipt
  }
  if (resource === 'archive' && action === 'verify-range') {
    const opts = options(flags, ['from-block', 'to-block', 'archive', 'checkpoint-set', 'output'])
    const from = decimal.parse(opts['from-block']), to = decimal.parse(opts['to-block'])
    if (BigInt(to) < BigInt(from) || BigInt(to)-BigInt(from) >= 10000n) throw new Error('INVALID_BLOCK_RANGE')
    const input = await planInput(context, undefined, from, to, opts.archive === undefined ? undefined : path.parse(opts.archive),
      opts['checkpoint-set'] === undefined ? undefined : path.parse(opts['checkpoint-set']))
    const user = await currentActor(context), temporary = await mkdtemp(join(tmpdir(), 'bb-archive-verify-')), target = join(temporary, 'verified')
    try {
      const digest = createHash('sha256').update(canonical(input)).digest('hex')
      const result = await createReaderRebuild(input.input, { operationId: randomUUID(), commandDigest: digest, planId: digest,
        actorId: user.userId, appId: context.appId, origin: context.origin, profile: context.profile, target, reason: 'Read-only independent archive range verification' }, input.endpointPins)
      if (result.status !== 'SUCCEEDED') process.exitCode = 5
      return artifact({ state: result.resultState, scope: input.input.scope, result: result.result, sourceId: input.input.sourceId,
        readOnlySource: true, publisherDatabaseAccess: false, retainedReader: false, liveActivationAllowed: false }, opts.output)
    } finally {
      // A failed native shutdown leaves a named lock and private cluster for
      // inspection; only a stopped target may be discarded automatically.
      if (!(await targetExists(join(temporary, '.reader-rebuild-' + createHash('sha256').update(target).digest('hex') + '.lock'))))
        await rm(temporary, { recursive: true, force: true })
    }
  }
  if (resource !== 'reader') return undefined
  if (action === 'compare') return compare(context, flags)
  if (action !== 'rebuild-plan' && action !== 'rebuild') return undefined
  const user = await localOperator(context)
  if (user.role !== 'owner') throw new Error('SCOPE_DENIED')
  if (action === 'rebuild-plan') {
    const opts = options(flags, ['target', 'to-finalized', 'archive', 'checkpoint-set', 'reason'], ['dry-run'])
    if (!opts['dry-run']) throw new Error('INVALID_ARGUMENTS')
    const target = await canonicalRestoreTarget(path.parse(opts.target))
    if (await targetExists(target)) throw new Failure(5, 'REBUILD_TARGET_EXISTS')
    const input = await planInput(context, hash.parse(opts['to-finalized']), undefined, undefined, opts.archive === undefined ? undefined : path.parse(opts.archive),
      opts['checkpoint-set'] === undefined ? undefined : path.parse(opts['checkpoint-set']))
    const body = bodySchema.parse({ target, ...input }), plan = await savePlan(context, 'reader-rebuild', body)
    return { planId: plan.planId, expectedRevision: plan.planId, target, appId: context.appId, actorId: user.userId, dryRun: true,
      scope: body.input.scope, requestedCheckpoints: body.input.requestedCheckpoints, archivePinned: body.input.archiveDirectory !== undefined,
      publisherDatabaseAccess: false, stateAfterRebuild: 'STOPPED', networkAccessAfterRebuild: 'DENY_ALL', liveActivationAllowed: false }
  }
  const opts = mutationOptions(flags, ['plan'], false, sha256)
  if (!opts.apply || opts['no-wait']) throw new Error('INVALID_ARGUMENTS')
  const plan = await readPlan(context, sha256.parse(opts.plan), 'reader-rebuild'), body = bodySchema.parse(plan.body)
  if (opts.expectedRevision !== plan.planId) throw new Failure(5, 'REVISION_CONFLICT')
  if (body.input.scope.applicationSha256 !== context.manifest.digest || body.input.scope.appId !== context.appId) throw new Error('MANIFEST_DIGEST_MISMATCH')
  const command = commandIdentity(context, user, 'reader.rebuild', body.target, { planId: plan.planId, reason: opts.reason })
  context.operation(command.key); context.command(command.commandDigest)
  if (await targetExists(body.target)) {
    const receipt = await readRebuildReceipt(context, body.target)
    if (receipt.operationId !== command.key || receipt.commandDigest !== command.commandDigest || receipt.planId !== plan.planId) throw new Failure(5, 'REBUILD_TARGET_EXISTS')
    if (receipt.status !== 'SUCCEEDED') process.exitCode = 5
    return { ...receipt, replayed: true }
  }
  const result = await createReaderRebuild(body.input, { operationId: command.key, commandDigest: command.commandDigest, planId: plan.planId,
    actorId: user.userId, appId: context.appId, origin: context.origin, profile: context.profile, target: body.target, reason: opts.reason }, body.endpointPins)
  if (result.status !== 'SUCCEEDED') process.exitCode = 5
  return result
}
