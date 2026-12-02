import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { readApplication, readBounded } from '@blobbus/config/files'
import { recordVerifiedRecovery } from '@blobbus/observability/recovery'
import { Failure } from './failure.ts'
import { verifyFullBackup, restoreFullBackup } from './full-backup.ts'
import { commandIdentity, mutationOptions, options, preview } from './operations-common.ts'
import { localOperator, type LocalOperationsContext } from './operations-local.ts'
import { canonicalRestoreTarget, readRestoreReceipt, sha256, targetExists, writeRestoreReceipt } from './operations-target.ts'
import { verifyRecoveredTarget } from './recovery-verification.ts'

const path = z.string().min(1).max(4096).refine(value => !value.includes('\0'))
const bundleManifest = z.object({ applicationSha256: sha256, postgres: z.object({ logicalSha256: sha256 }) })
function bundleIdentity(bundle: string, expected: string, context: LocalOperationsContext) {
  const bytes = readBounded(join(bundle, 'manifest.json'), 262144)
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Failure(6, 'BACKUP_MANIFEST_MISMATCH')
  const info = bundleManifest.parse(parseExactJson(bytes, 262144))
  const manifest = readApplication(join(bundle, 'configuration', 'application.json'), info.applicationSha256, join(bundle, 'configuration', 'schemas'))
  if (manifest.appId !== context.appId || manifest.domain.chainId !== context.manifest.domain.chainId ||
      manifest.domain.verifyingContract !== context.manifest.domain.verifyingContract) throw new Failure(6, 'BACKUP_SCOPE_MISMATCH')
  return info
}

export async function backupOperationCommand(resource: string | undefined, action: string | undefined, flags: string[], context: LocalOperationsContext): Promise<unknown | undefined> {
  if (resource === 'operation' && action === 'get' && flags.some(value => value === '--target' || value.startsWith('--target='))) {
    const opts = options(flags, ['id', 'target']), id = z.uuid().parse(opts.id)
    await localOperator(context)
    const target = await canonicalRestoreTarget(path.parse(opts.target)), receipt = await readRestoreReceipt(context, target)
    if (receipt.operationId !== id) throw new Failure(5, 'OPERATION_NOT_FOUND')
    context.operation(receipt.operationId)
    return receipt
  }
  if (resource === 'recovery' && action === 'verify') {
    const opts = options(flags, ['target', 'checkpoint-set'])
    await localOperator(context)
    const target = await canonicalRestoreTarget(path.parse(opts.target)), receipt = await readRestoreReceipt(context, target)
    context.operation(receipt.operationId)
    return verifyRecoveredTarget(context, receipt, path.parse(opts['checkpoint-set']))
  }
  if (resource !== 'backup' || !['verify', 'restore'].includes(action ?? '')) return undefined
  const user = await localOperator(context)
  if (user.role !== 'owner') throw new Failure(3, 'SCOPE_DENIED')
  const opts = action === 'restore'
    ? mutationOptions(flags, ['bundle', 'sha256', 'key-file', 'target'], false, sha256)
    : options(flags, ['bundle', 'sha256', 'key-file'])
  const bundle = resolve(path.parse(opts.bundle)), pin = sha256.parse(opts.sha256), key = resolve(path.parse(opts['key-file']))
  if (opts['no-wait']) throw new Failure(2, 'INVALID_ARGUMENTS')
  if (action === 'verify') {
    const info = bundleIdentity(bundle, pin, context), result = await verifyFullBackup(bundle, pin, key)
    await recordVerifiedRecovery({ store: 'full', action: 'verify', result })
    return { state: 'VERIFIED', appId: context.appId, ...result, logicalSha256: info.postgres.logicalSha256,
      checkpointCompletenessAssessed: false, liveActivationAllowed: false }
  }
  const target = await canonicalRestoreTarget(path.parse(opts.target))
  const body = { sourceSha256: pin, target, reason: z.string().parse(opts.reason) }
  const identity = commandIdentity(context, user, 'backup.restore', target, body)
  context.command(identity.commandDigest)
  if (opts.apply && opts.expectedRevision !== pin) throw new Failure(5, 'REVISION_CONFLICT')
  if (await targetExists(target)) {
    if (!opts.apply) return preview(context, 'backup.restore', target, body, { expectedRevision: pin }, 'RESTORE_TARGET_EXISTS')
    const receipt = await readRestoreReceipt(context, target)
    if (receipt.commandDigest !== identity.commandDigest || receipt.sourceSha256 !== pin || receipt.operationId !== identity.key)
      throw new Failure(5, 'RESTORE_TARGET_EXISTS')
    context.operation(receipt.operationId)
    return { ...receipt, replayed: true, checkpointCompletenessAssessed: false, liveActivationAllowed: false }
  }
  const info = bundleIdentity(bundle, pin, context)
  if (!opts.apply) {
    const verified = await verifyFullBackup(bundle, pin, key)
    return preview(context, 'backup.restore', target, body, { expectedRevision: pin, verified,
      stateAfterRestore: 'STOPPED', networkAccessAfterRestore: 'DENY_ALL', liveActivationAllowed: false })
  }
  // The full backup implementation serializes target creation and rejects an
  // existing destination. A lost response can only replay this immutable receipt.
  context.operation(identity.key)
  const restored = await restoreFullBackup(bundle, pin, key, target)
  const receipt = await writeRestoreReceipt(target, { operationId: identity.key, commandDigest: identity.commandDigest,
    actorId: user.userId, appId: context.appId, origin: context.origin, profile: context.profile, target,
    sourceSha256: pin, applicationSha256: info.applicationSha256, logicalSha256: info.postgres.logicalSha256,
    cutoff: restored.cutoff, reason: body.reason,
    publisherMigrationRequired: z.boolean().parse(restored.publisherMigrationRequired),
    migrationRequirements: z.strictObject({ publisher: z.boolean(), reader: z.boolean(), control: z.boolean() }).parse(restored.migrationRequirements) })
  return { ...receipt, replayed: false, checkpointCompletenessAssessed: false, liveActivationAllowed: false }
}
