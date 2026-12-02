import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { readApplication, readBounded } from '@blobbus/config/files'
import { Failure } from './failure.ts'
import { currentActor, hash, type OperationsContext } from './operations-common.ts'
import { canonical, privateDocument } from './operations-plans.ts'
import { assertStoppedTarget, canonicalRestoreTarget, sha256, targetExists, targetInventory } from './operations-target.ts'
import { durable, publishDirectory, staging, writeManifest } from './backup-files.ts'
import { indexScope, readReaderIndex } from './reader-index.ts'
import { readerRebuildInput, type RebuildInput } from './reader-rebuild-input.ts'

const run = promisify(execFile)
const native = fileURLToPath(new URL('../../../infra/recovery/reader-native.sh', import.meta.url))
const binding = z.strictObject({ operationId: z.uuid(), commandDigest: sha256, planId: sha256,
  actorId: z.uuid(), appId: hash, origin: z.string(), profile: z.string(), target: z.string(), reason: z.string().min(1).max(500) })
export type RebuildBinding = z.infer<typeof binding>
const resultSchema = z.object({ state: z.enum(['VERIFIED', 'INCOMPLETE', 'FAILED']), publisherDatabaseAccess: z.literal(false), liveActivationAllowed: z.literal(false) })
const receiptSchema = binding.extend({ format: z.literal('blobbus-operator-reader-rebuild-v1'),
  status: z.enum(['SUCCEEDED', 'FAILED']), resultState: z.enum(['VERIFIED', 'INCOMPLETE', 'FAILED']), completedAt: z.iso.datetime(),
  verificationScope: z.enum(['REQUESTED_SIGNED_PREFIXES', 'CANONICAL_RANGE_ONLY']),
  signedPrefixCompleteness: z.enum(['VERIFIED_REQUESTED_PREFIXES', 'NOT_VERIFIED']),
  state: z.literal('STOPPED'), networkAccess: z.literal('DENY_ALL'), scope: indexScope,
  inventory: z.strictObject({ sha256, files: z.number().int().nonnegative(), directories: z.number().int().positive(), bytes: z.string().regex(/^(0|[1-9][0-9]*)$/) }),
})

async function writePrivate(path: string, bytes: Uint8Array | string) {
  const file = await open(path, 'wx', 0o600)
  try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
}
/** URL files can carry credentials, so they are pinned and never retained in output. */
export async function endpointPin(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || (before.mode & 0o077n) !== 0n || before.size > 8192n) throw new Error('INVALID_SECRET_FILE')
    const bytes = await file.readFile(), after = await file.stat({ bigint: true })
    if (bytes.length !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('SOURCE_CONFIGURATION_CHANGED')
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
  } finally { await file.close() }
}
async function snapshotInput(input: RebuildInput, stage: string, endpointPins: { execution: string; beacon: string }): Promise<RebuildInput> {
  const configuration = join(stage, 'configuration'), secrets = join(stage, 'credentials')
  await mkdir(configuration, { mode: 0o700 }); await mkdir(join(configuration, 'schemas'), { mode: 0o700 }); await mkdir(secrets, { mode: 0o700 })
  const manifest = readBounded(input.manifestFile, 1048576)
  if (createHash('sha256').update(manifest).digest('hex') !== input.scope.applicationSha256) throw new Error('MANIFEST_DIGEST_MISMATCH')
  const references = z.object({ schemas: z.array(z.object({ file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.json$/) })).max(256) }).parse(parseExactJson(manifest, 1048576))
  await writePrivate(join(configuration, 'application.json'), manifest)
  for (const name of new Set(references.schemas.map(row => row.file))) await writePrivate(join(configuration, 'schemas', name), readBounded(join(input.schemas, name), 131072))
  readApplication(join(configuration, 'application.json'), input.scope.applicationSha256, join(configuration, 'schemas'))
  const deployment = readBounded(input.deploymentFile, 131072)
  if (createHash('sha256').update(deployment).digest('hex') !== input.deploymentSha256) throw new Error('MANIFEST_DIGEST_MISMATCH')
  await writePrivate(join(configuration, 'deployment.json'), deployment)
  const execution = await endpointPin(input.executionUrlFile), beacon = await endpointPin(input.beaconUrlFile)
  if (execution.sha256 !== endpointPins.execution || beacon.sha256 !== endpointPins.beacon) throw new Error('SOURCE_CONFIGURATION_CHANGED')
  await writePrivate(join(secrets, 'execution.url'), execution.bytes); await writePrivate(join(secrets, 'beacon.url'), beacon.bytes)
  await durable(join(configuration, 'schemas')); await durable(configuration); await durable(secrets)
  return readerRebuildInput.parse({ ...input, manifestFile: join(configuration, 'application.json'), schemas: join(configuration, 'schemas'),
    deploymentFile: join(configuration, 'deployment.json'), executionUrlFile: join(secrets, 'execution.url'), beaconUrlFile: join(secrets, 'beacon.url') })
}

/** Serializes one exact NEW destination. The worker is a separate, scrubbed process. */
export async function createReaderRebuild(input: RebuildInput, receiptBinding: RebuildBinding, endpointPins: { execution: string; beacon: string }) {
  const entry = binding.parse(receiptBinding), target = entry.target, parent = dirname(target)
  if (target !== await canonicalRestoreTarget(target)) throw new Error('INVALID_REBUILD_TARGET')
  if (entry.appId !== input.scope.appId) throw new Error('REBUILD_SCOPE_MISMATCH')
  const lockName = join(parent, '.reader-rebuild-' + createHash('sha256').update(target).digest('hex') + '.lock')
  let lock
  try { lock = await open(lockName, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Failure(7, 'UNKNOWN_REQUIRES_INSPECTION'); throw error }
  let stage: string | undefined, unsafe = false
  try {
    if (await targetExists(target)) throw new Failure(5, 'REBUILD_TARGET_EXISTS')
    stage = await staging(parent)
    await lock.writeFile(canonical({ target, stage, operationId: entry.operationId, commandDigest: entry.commandDigest }) + '\n'); await lock.sync(); await durable(parent)
    const nativeInput = await snapshotInput(input, stage, endpointPins)
    await mkdir(join(stage, 'postgres'), { mode: 0o700 })
    await writePrivate(join(stage, 'postgres', 'input.json'), canonical(nativeInput) + '\n')
    // Do not inherit any source PG settings, Node injection options or signers.
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, BB_PG_RESTORE_TRANSPORT: process.env.BB_PG_RESTORE_TRANSPORT ?? 'unix' }
    const { stdout } = await run('bash', [native, join(stage, 'postgres')], { env, maxBuffer: 1048576 }).catch(() => { throw new Error('READER_NATIVE_REBUILD_FAILED') })
    z.strictObject({ state: z.literal('STOPPED'), networkAccess: z.literal('DENY_ALL'), publisherDatabaseAccess: z.literal(false) }).parse(JSON.parse(stdout))
    await rm(join(stage, 'credentials'), { recursive: true })
    await assertStoppedTarget(stage)
    const result = resultSchema.passthrough().parse(await privateDocument(join(stage, 'postgres', 'result.json')))
    const verificationScope = input.requestedCheckpoints.length > 0 ? 'REQUESTED_SIGNED_PREFIXES' : 'CANONICAL_RANGE_ONLY'
    const signedPrefixCompleteness = verificationScope === 'REQUESTED_SIGNED_PREFIXES' && result.state !== 'FAILED' && result.checkpointComplete === true ? 'VERIFIED_REQUESTED_PREFIXES' : 'NOT_VERIFIED'
    if (result.state !== 'FAILED') {
      if (result.verificationScope !== verificationScope || result.signedPrefixCompleteness !== signedPrefixCompleteness) throw new Error('REBUILD_SCOPE_MISMATCH')
      if (result.state === 'VERIFIED' && verificationScope === 'REQUESTED_SIGNED_PREFIXES' && signedPrefixCompleteness !== 'VERIFIED_REQUESTED_PREFIXES') throw new Error('REBUILD_SCOPE_MISMATCH')
      const index = await readReaderIndex(join(stage, 'postgres', 'reader-index.jsonl'))
      if (canonical(index.scope) !== canonical(input.scope)) throw new Error('REBUILD_SCOPE_MISMATCH')
    }
    await writeManifest(stage, { format: 'blobbus-reader-rebuild-v1', scope: input.scope, deploymentSha256: input.deploymentSha256,
      sourceId: input.sourceId, archiveInventorySha256: input.archiveInventorySha256 ?? null, requestedCheckpoints: input.requestedCheckpoints,
      state: 'STOPPED', networkAccess: 'DENY_ALL', result })
    for (const name of ['result.json', 'data/pg_hba.conf', 'data']) await durable(join(stage, 'postgres', name))
    await durable(join(stage, 'postgres')); await durable(stage)
    const receipt = receiptSchema.parse({ ...entry, format: 'blobbus-operator-reader-rebuild-v1', completedAt: new Date().toISOString(),
      status: result.state === 'VERIFIED' ? 'SUCCEEDED' : 'FAILED', resultState: result.state, state: 'STOPPED', networkAccess: 'DENY_ALL',
      verificationScope, signedPrefixCompleteness,
      scope: input.scope, inventory: await targetInventory(stage) })
    await writePrivate(join(stage, 'operator-receipt.json'), canonical(receipt) + '\n')
    if (await targetExists(target)) throw new Failure(5, 'REBUILD_TARGET_EXISTS')
    await publishDirectory(stage, parent, basename(target))
    return { ...receipt, result, replayed: false }
  } catch (error) {
    if (stage && await targetExists(join(stage, 'postgres', 'data', 'postmaster.pid'))) throw new Failure(7, 'UNKNOWN_REQUIRES_INSPECTION')
    throw error
  } finally {
    // Never delete a live private cluster when shutdown could not be proved.
    unsafe = Boolean(stage && await targetExists(join(stage, 'postgres', 'data', 'postmaster.pid')))
    if (stage && !unsafe) await rm(stage, { recursive: true, force: true })
    await lock.close()
    if (!unsafe) await rm(lockName)
  }
}

export async function readRebuildReceipt(context: OperationsContext, target: string) {
  const user = await currentActor(context)
  await assertStoppedTarget(target)
  let receipt
  try { receipt = receiptSchema.parse(await privateDocument(join(target, 'operator-receipt.json'))) }
  catch { throw new Failure(7, 'UNKNOWN_REQUIRES_INSPECTION') }
  if (receipt.target !== target || receipt.actorId !== user.userId || receipt.appId !== context.appId || receipt.origin !== context.origin || receipt.profile !== context.profile) throw new Failure(3, 'SCOPE_DENIED')
  if (canonical(receipt.inventory) !== canonical(await targetInventory(target))) throw new Failure(6, 'RESTORE_TARGET_CHANGED')
  const manifest = z.object({ format: z.literal('blobbus-reader-rebuild-v1'), scope: indexScope, result: resultSchema.passthrough() }).parse(await privateDocument(join(target, 'manifest.json')))
  if (canonical(manifest.scope) !== canonical(receipt.scope) || manifest.result.state !== receipt.resultState) throw new Failure(6, 'REBUILD_SCOPE_MISMATCH')
  if (manifest.result.state !== 'FAILED' && (manifest.result.verificationScope !== receipt.verificationScope ||
      manifest.result.signedPrefixCompleteness !== receipt.signedPrefixCompleteness)) throw new Failure(6, 'REBUILD_SCOPE_MISMATCH')
  return { ...receipt, result: manifest.result }
}
