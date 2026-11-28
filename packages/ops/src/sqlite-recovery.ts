import { backup, DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, rm } from 'node:fs/promises'
import type { Buffer } from 'node:buffer'
import {
  backupKey,
  decimal,
  sha256,
  encryptedFile,
  encryptFile,
  decryptFile,
  staging,
  publishDirectory,
  writeManifest,
} from './backup-files.ts'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { verifyProducer } from '../../../apps/demo-producer/src/database.ts'
import { verifyConsumerSnapshot } from '../../../apps/demo-consumer/src/database.ts'

const roles = ['producer', 'consumer'] as const
type Role = (typeof roles)[number]
const summary = z.strictObject({
  schemaVersion: z.number().int().positive(),
  rows: z.record(z.string(), decimal),
  headsSha256: sha256,
})
const member = encryptedFile.extend({ summary })
const manifest = z.strictObject({
  format: z.literal('blobbus-sqlite-backup-v1'),
  id: z.uuid(),
  cutoff: z.iso.datetime(),
  producer: member,
  consumer: member,
})
type Manifest = z.infer<typeof manifest>
const tables = {
  producer: [
    'producer_lanes',
    'outbox',
    'business_entities',
    'job_drafts',
    'job_identity_reservations',
    'job_command_receipts',
  ],
  consumer: ['subscriptions', 'inbox', 'jobs', 'local_cursors', 'ack_outbox'],
}
const heads = {
  producer:
    'SELECT hex(lane_id) AS lane,last_sequence AS seq,hex(last_event_id) AS event FROM producer_lanes ORDER BY lane_id',
  consumer:
    'SELECT subscription_id AS sub,lane_key AS lane,last_sequence AS seq,hex(last_event_id) AS event FROM local_cursors ORDER BY subscription_id,lane_key',
}

function describe(role: Role, file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (role === 'producer') verifyProducer(db)
    else verifyConsumerSnapshot(db)
    if (
      db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw new Error('SQLITE_INTEGRITY_FAILED')
    const rows: Record<string, string> = {}
    const schemaVersion = Number(
      db.prepare('PRAGMA user_version').get()?.user_version,
    )
    const members =
      role === 'consumer' && schemaVersion >= 2
        ? [...tables[role], 'effect_outbox']
        : tables[role]
    for (const table of members)
      rows[table] = String(
        db.prepare('SELECT CAST(count(*) AS TEXT) AS n FROM ' + table).get()?.n,
      )
    const h = createHash('sha256')
    for (const item of db.prepare(heads[role]).iterate())
      h.update(JSON.stringify(Object.values(item)) + '\n')
    return {
      schemaVersion,
      rows,
      headsSha256: h.digest('hex'),
    }
  } finally {
    db.close()
  }
}
async function snapshot(source: string, scratch: string) {
  // Pin both WAL snapshots while writes to either store are excluded. Copy from
  // those same read transactions after releasing the short writer barrier.
  const locks: DatabaseSync[] = [],
    reads: DatabaseSync[] = []
  try {
    for (const role of roles) {
      const path = join(source, role + '.sqlite')
      if (!(await lstat(path)).isFile())
        throw new Error('SOURCE_DATABASE_REQUIRED')
      const lock = new DatabaseSync(path)
      locks.push(lock)
      lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
      if (lock.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal')
        throw new Error('SOURCE_WAL_REQUIRED')
    }
    for (const role of roles) {
      const db = new DatabaseSync(join(source, role + '.sqlite'), {
        readOnly: true,
      })
      reads.push(db)
      db.exec('PRAGMA trusted_schema=OFF; BEGIN')
      if (role === 'producer') verifyProducer(db)
      else verifyConsumerSnapshot(db)
    }
    const cutoff = new Date().toISOString()
    for (const lock of locks) lock.exec('ROLLBACK')
    for (const [index, role] of roles.entries())
      await backup(reads[index]!, join(scratch, role + '.sqlite'))
    return cutoff
  } finally {
    for (const db of [...reads, ...locks].reverse()) db.close()
  }
}
const binding = (id: string, role: Role) =>
  'blobbus-sqlite-backup-v1/' + id + '/' + role
async function encrypt(
  scratch: string,
  stage: string,
  id: string,
  role: Role,
  key: Buffer,
) {
  const source = join(scratch, role + '.sqlite')
  return {
    ...(await encryptFile(
      source,
      join(stage, role + '.gcm'),
      binding(id, role),
      key,
    )),
    summary: describe(role, source),
  }
}
async function unpack(
  bundle: string,
  target: string,
  info: Manifest,
  key: Buffer,
) {
  for (const role of roles) {
    const output = join(target, role + '.sqlite')
    await decryptFile(
      join(bundle, role + '.gcm'),
      output,
      binding(info.id, role),
      key,
      info[role],
    )
    if (!isDeepStrictEqual(describe(role, output), info[role].summary))
      throw new Error('BACKUP_MEMBER_MISMATCH')
  }
}
export async function createSqliteBackup(
  source: string,
  output: string,
  keyFile: string,
) {
  const key = await backupKey(keyFile)
  const stage = await staging(output)
  try {
    const scratch = await staging(tmpdir())
    try {
      const cutoff = await snapshot(source, scratch),
        id = randomUUID()
      const info = manifest.parse({
        format: 'blobbus-sqlite-backup-v1',
        id,
        cutoff,
        producer: await encrypt(scratch, stage, id, 'producer', key),
        consumer: await encrypt(scratch, stage, id, 'consumer', key),
      })
      const sha256 = await writeManifest(stage, info)
      const verify = await staging(scratch)
      await unpack(stage, verify, info, key)
      const path = await publishDirectory(stage, output, 'sqlite-' + id)
      return { path, sha256, cutoff }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  } finally {
    key.fill(0)
    await rm(stage, { recursive: true, force: true })
  }
}
export async function recoverSqliteBackup(
  bundle: string,
  expected: string,
  keyFile: string,
  output?: string,
) {
  const bytes = readBounded(join(bundle, 'manifest.json'), 65536)
  if (
    createHash('sha256').update(bytes).digest('hex') !== sha256.parse(expected)
  )
    throw new Error('BACKUP_MANIFEST_MISMATCH')
  const info = manifest.parse(parseExactJson(bytes, 65536))
  const key = await backupKey(keyFile)
  const stage = await staging(output ?? tmpdir())
  try {
    await unpack(bundle, stage, info, key)
    const result = {
      id: info.id,
      cutoff: info.cutoff,
      producer: info.producer.summary,
      consumer: info.consumer.summary,
    }
    if (!output) return result
    const path = await publishDirectory(
      stage,
      output,
      'offline-' + randomUUID(),
    )
    return { ...result, path }
  } finally {
    key.fill(0)
    await rm(stage, { recursive: true, force: true })
  }
}
