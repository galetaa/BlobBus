import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, readdir, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { Failure } from './failure.ts'
import { canonical, privateDocument } from './operations-plans.ts'
import { currentActor, hash, type OperationsContext } from './operations-common.ts'

export const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const receiptName = 'operator-receipt.json'
const inventorySchema = z.strictObject({ sha256, files: z.number().int().nonnegative(), directories: z.number().int().positive(), bytes: z.string().regex(/^(0|[1-9][0-9]*)$/) })
export const restoreReceipt = z.strictObject({
  format: z.literal('blobbus-operator-restore-v1'), operationId: z.uuid(), commandDigest: sha256,
  actorId: z.uuid(), appId: hash, origin: z.string(), profile: z.string(), target: z.string(),
  sourceSha256: sha256, applicationSha256: sha256, logicalSha256: sha256, cutoff: z.iso.datetime(),
  publisherMigrationRequired: z.boolean(),
  migrationRequirements: z.strictObject({ publisher: z.boolean(), reader: z.boolean(), control: z.boolean() }),
  completedAt: z.iso.datetime(), status: z.literal('SUCCEEDED'), reason: z.string().min(1).max(500),
  state: z.literal('STOPPED'), networkAccess: z.literal('DENY_ALL'), inventory: inventorySchema,
}).refine(value => value.publisherMigrationRequired === value.migrationRequirements.publisher)
export type RestoreReceipt = z.infer<typeof restoreReceipt>

async function privateDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Failure(3, 'UNSAFE_RESTORE_DIRECTORY')
}
export async function canonicalRestoreTarget(path: string) {
  const absolute = resolve(path), parent = await realpath(dirname(absolute))
  await privateDirectory(parent)
  const target = join(parent, basename(absolute))
  if (target === parent) throw new Failure(2, 'INVALID_RESTORE_TARGET')
  return target
}
export async function targetExists(target: string) {
  try { await lstat(target); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Digest all stopped target bytes and permissions. This is not checkpoint evidence. */
export async function targetInventory(target: string) {
  const digest = createHash('sha256')
  let files = 0, directories = 0, bytes = 0n
  async function walk(relative: string): Promise<void> {
    const path = join(target, relative), before = await lstat(path, { bigint: true })
    if (before.isSymbolicLink() || before.uid !== BigInt(process.getuid!()) || (before.mode & 0o077n) !== 0n)
      throw new Failure(6, 'RESTORE_TARGET_UNSAFE_MEMBER')
    const mode = Number(before.mode & 0o777n)
    if (before.isDirectory()) {
      directories++
      digest.update(canonical({ path: relative, kind: 'directory', mode }) + '\n')
      const names = (await readdir(path)).sort()
      for (const name of names) {
        if (!relative && name === receiptName) continue
        if (files + directories >= 1000000) throw new Failure(6, 'RESTORE_INVENTORY_LIMIT')
        await walk(relative ? relative + '/' + name : name)
      }
      const after = await lstat(path, { bigint: true })
      if (before.ino !== after.ino || before.dev !== after.dev || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
        throw new Failure(6, 'RESTORE_TARGET_CHANGED')
      return
    }
    if (!before.isFile() || before.nlink !== 1n) throw new Failure(6, 'RESTORE_TARGET_UNSAFE_MEMBER')
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const pinned = await handle.stat({ bigint: true })
      if (!pinned.isFile() || pinned.ino !== before.ino || pinned.dev !== before.dev || pinned.size !== before.size || pinned.mtimeNs !== before.mtimeNs || pinned.ctimeNs !== before.ctimeNs)
        throw new Failure(6, 'RESTORE_TARGET_CHANGED')
      const contents = createHash('sha256')
      for await (const chunk of handle.createReadStream({ autoClose: false })) contents.update(chunk)
      const after = await handle.stat({ bigint: true }), pathAfter = await lstat(path, { bigint: true })
      if (pinned.size !== after.size || pinned.mtimeNs !== after.mtimeNs || pinned.ctimeNs !== after.ctimeNs ||
          pinned.ino !== pathAfter.ino || pinned.dev !== pathAfter.dev)
        throw new Failure(6, 'RESTORE_TARGET_CHANGED')
      digest.update(canonical({ path: relative, kind: 'file', mode, bytes: String(after.size), sha256: contents.digest('hex') }) + '\n')
      files++; bytes += after.size
    } finally { await handle.close() }
  }
  await walk('')
  return inventorySchema.parse({ sha256: digest.digest('hex'), files, directories, bytes: String(bytes) })
}

export async function assertStoppedTarget(target: string) {
  await privateDirectory(target)
  if (await targetExists(join(target, 'postgres', 'data', 'postmaster.pid'))) throw new Failure(6, 'RESTORE_TARGET_RUNNING')
  const path = join(target, 'postgres', 'data', 'pg_hba.conf'), file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536) throw new Failure(6, 'RESTORE_NETWORK_NOT_DENIED')
    const rows = (await file.readFile('utf8')).split('\n').map(line => line.split('#')[0]!.trim()).filter(Boolean)
    if (!rows.length || rows.some(line => !/^(?:local\s+\S+\s+\S+\s+reject|host\s+\S+\s+\S+\s+\S+\s+reject)$/.test(line)))
      throw new Failure(6, 'RESTORE_NETWORK_NOT_DENIED')
  } finally { await file.close() }
}
export async function writeRestoreReceipt(target: string, input: Omit<RestoreReceipt, 'format' | 'inventory' | 'completedAt' | 'status' | 'state' | 'networkAccess'>) {
  await assertStoppedTarget(target)
  const inventory = await targetInventory(target)
  const receipt = restoreReceipt.parse({ ...input, format: 'blobbus-operator-restore-v1', completedAt: new Date().toISOString(),
    status: 'SUCCEEDED', state: 'STOPPED', networkAccess: 'DENY_ALL', inventory })
  const temporary = join(target, '.operator-receipt-' + randomUUID() + '.tmp')
  const file = await open(temporary, 'wx', 0o600)
  try { await file.writeFile(canonical(receipt) + '\n'); await file.sync() } finally { await file.close() }
  try { await link(temporary, join(target, receiptName)) } finally { await unlink(temporary) }
  const directory = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await directory.sync() } finally { await directory.close() }
  return receipt
}
export async function readRestoreReceipt(context: OperationsContext, target: string) {
  const user = await currentActor(context)
  await assertStoppedTarget(target)
  let receipt: RestoreReceipt
  try { receipt = restoreReceipt.parse(await privateDocument(join(target, receiptName))) }
  catch { throw new Failure(7, 'UNKNOWN_REQUIRES_INSPECTION') }
  if (receipt.target !== target || receipt.actorId !== user.userId || receipt.appId !== context.appId ||
      receipt.origin !== context.origin || receipt.profile !== context.profile) throw new Failure(3, 'SCOPE_DENIED')
  const inventory = await targetInventory(target)
  if (canonical(inventory) !== canonical(receipt.inventory)) throw new Failure(6, 'RESTORE_TARGET_CHANGED')
  return receipt
}
