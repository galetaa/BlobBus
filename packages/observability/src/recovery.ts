import { constants, closeSync, fstatSync, fsyncSync, openSync, readSync, writeSync, renameSync, unlinkSync, lstatSync, rmSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AlertInput } from './alerts.js'
import type { MetricsRegistry } from './metrics.js'

const stores = ['postgres', 'cloud', 'sqlite', 'full'] as const
type Store = (typeof stores)[number]
type Action = 'create' | 'verify' | 'restore' | 'drill'
interface Observation { cutoff: string; verifiedAt: string; successTotal: number; action: Action; logicalSha256?: string; sha256?: string }
interface Journal { version: 1; observations: Partial<Record<Store, Observation>> }
function protectedDirectory(file: string) {
  const directory = dirname(file), info = lstatSync(directory)
  if (!isAbsolute(file) || !info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error('UNSAFE_RECOVERY_OBSERVATION_DIRECTORY')
}
function read(file: string): Journal {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd), bytes = Buffer.alloc(16385)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > 16384) throw new Error('INVALID_RECOVERY_OBSERVATION')
    const size = readSync(fd, bytes, 0, bytes.length, 0)
    if (size > 16384) throw new Error('INVALID_RECOVERY_OBSERVATION')
    const value: unknown = JSON.parse(bytes.subarray(0, size).toString('utf8'))
    if (!value || typeof value !== 'object') throw new Error('INVALID_RECOVERY_OBSERVATION')
    const record = value as Journal
    if (record.version !== 1 || !record.observations || Object.keys(record.observations).some(store => !(stores as readonly string[]).includes(store))) throw new Error('INVALID_RECOVERY_OBSERVATION')
    for (const item of Object.values(record.observations)) {
      if (!item || !validTime(item.cutoff) || !validTime(item.verifiedAt) || Date.parse(item.cutoff) > Date.parse(item.verifiedAt) || !Number.isSafeInteger(item.successTotal) || item.successTotal < 1 || !['create', 'verify', 'restore', 'drill'].includes(item.action) || [item.sha256, item.logicalSha256].some(hash => hash !== undefined && !/^[0-9a-f]{64}$/.test(hash))) throw new Error('INVALID_RECOVERY_OBSERVATION')
    }
    return record
  } finally { closeSync(fd) }
}
function validTime(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value) && Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now()
}
/** Called only after the backup implementation has decrypted/restored/verified every item in its scope. */
export async function recordVerifiedRecovery(input: { store: Store; action: Action; result: unknown }) {
  const file = process.env.BB_RECOVERY_OBSERVATION_FILE
  if (!file) return
  protectedDirectory(file)
  const data = input.result as { cutoff?: unknown; logicalSha256?: unknown; sha256?: unknown }
  if (!(stores as readonly string[]).includes(input.store) || !['create', 'verify', 'restore', 'drill'].includes(input.action) || !data || !validTime(data.cutoff)) throw new Error('INVALID_RECOVERY_OBSERVATION')
  for (const hash of [data.logicalSha256, data.sha256]) if (hash !== undefined && (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) throw new Error('INVALID_RECOVERY_OBSERVATION')
  const lock = file + '.lock'
  let fd: number
  try { fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600) } catch { throw new Error('RECOVERY_OBSERVATION_BUSY') }
  const stage = file + '.' + randomUUID() + '.tmp'
  try {
    let journal: Journal = { version: 1, observations: {} }
    try { journal = read(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const previous = journal.observations[input.store]
    const successTotal = (previous?.successTotal ?? 0) + 1
    if (!Number.isSafeInteger(successTotal)) throw new Error('RECOVERY_OBSERVATION_OVERFLOW')
    // Rechecking an older backup must not make its cutoff look newer. Drills have
    // no retained artifact and therefore cannot refresh the full-backup timestamp.
    journal.observations[input.store] = {
      cutoff: data.cutoff,
      verifiedAt: new Date().toISOString(), successTotal, action: input.action,
      ...(typeof data.logicalSha256 === 'string' ? { logicalSha256: data.logicalSha256 } : {}),
      ...(typeof data.sha256 === 'string' ? { sha256: data.sha256 } : {}),
    }
    if (previous && Date.parse(previous.cutoff) > Date.parse(data.cutoff)) journal.observations[input.store] = { ...previous, successTotal }
    if (input.store === 'full' && input.action === 'drill') throw new Error('RETAINED_FULL_BACKUP_REQUIRED')
    const writer = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    try { writeSync(writer, JSON.stringify(journal) + '\n'); fsyncSync(writer) } finally { closeSync(writer) }
    renameSync(stage, file)
    const directory = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(directory) } finally { closeSync(directory) }
  } finally {
    closeSync(fd)
    rmSync(stage, { force: true })
    unlinkSync(lock)
  }
}

/** Only a verified retained full bundle satisfies the RPO alarm. Partial stores remain evidence. */
export function recoveryObservation(registry: MetricsRegistry): AlertInput {
  const file = process.env.BB_RECOVERY_OBSERVATION_FILE
  if (!file) return {}
  protectedDirectory(file)
  let journal: Journal
  try { journal = read(file) } catch (error) {
    registry.set('backup_verified', 0)
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { backupConfigured: true, backupVerified: false }
    return { backupConfigured: true, backupVerified: false, backupFailed: true }
  }
  registry.set('restore_verify_total', Object.values(journal.observations).reduce((n, row) => n + row.successTotal, 0), { outcome: 'success' })
  const full = journal.observations.full
  registry.set('backup_verified', full ? 1 : 0)
  if (!full) return { backupConfigured: true, backupVerified: false }
  const age = Math.max(0, Date.now() - Date.parse(full.cutoff)) / 1000
  registry.set('backup_age_seconds', age)
  return { backupConfigured: true, backupVerified: true, backupAgeSeconds: age, backupFailed: false }
}
