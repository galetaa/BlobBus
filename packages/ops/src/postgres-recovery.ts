import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import {
  backupKey,
  decryptFile,
  durable,
  encryptedFile,
  encryptFile,
  publishDirectory,
  sha256,
  staging,
  writeManifest,
} from './backup-files.ts'

const run = promisify(execFile)
const native = fileURLToPath(
  new URL('../../../infra/recovery/pg-native.sh', import.meta.url),
)
const snapshot = z.strictObject({
  cutoff: z.iso.datetime(),
  logicalSha256: sha256,
})
type Store = 'postgres' | 'cloud'
const formats = {
  postgres: 'blobbus-postgres-backup-v1',
  cloud: 'blobbus-cloud-backup-v1',
} as const
const manifest = (store: Store) =>
  snapshot.extend({
    format: z.literal(formats[store]),
    id: z.uuid(),
    database: encryptedFile,
  })
const binding = (store: Store, id: string) =>
  formats[store] + '/' + id + '/database'
async function capture(directory: string, store: Store) {
  const { stdout } = await run('bash', [
    native,
    'capture',
    directory,
    directory,
    store,
  ]).catch(() => {
    throw new Error('POSTGRES_CAPTURE_FAILED')
  })
  return snapshot.parse(JSON.parse(stdout))
}
async function restore(
  dumpDir: string,
  target: string,
  expected: string,
  store: Store,
) {
  const { stdout } = await run('bash', [
    native,
    'restore',
    dumpDir,
    target,
    store,
  ]).catch(() => {
    throw new Error('POSTGRES_RESTORE_FAILED')
  })
  const verified = z
    .strictObject({
      logicalSha256: sha256,
      publisherMigrationRequired: z.boolean(),
      migrationRequirements: z.strictObject({ publisher: z.boolean(), reader: z.boolean(), control: z.boolean() }),
    })
    .parse(JSON.parse(stdout))
  if (verified.logicalSha256 !== expected)
    throw new Error('RESTORED_CONTENT_OR_PRIVILEGES_MISMATCH')
  await durable(join(target, 'data', 'pg_hba.conf'))
  if (store === 'postgres') await durable(join(target, 'reader-evidence.jsonl'))
  await durable(join(target, 'data'))
  return { publisherMigrationRequired: verified.publisherMigrationRequired, migrationRequirements: verified.migrationRequirements }
}
export async function createPostgresBackup(
  output: string,
  keyFile: string,
  store: Store = 'postgres',
) {
  const stage = await staging(output)
  try {
    const scratch = await staging(tmpdir())
    try {
      const key = await backupKey(keyFile)
      try {
        const observed = await capture(scratch, store),
          id = randomUUID(),
          archive = join(stage, 'database.gcm')
        const part = await encryptFile(
          join(scratch, 'store.dump'),
          archive,
          binding(store, id),
          key,
        )
        const info = manifest(store).parse({
          ...observed,
          format: formats[store],
          id,
          database: part,
        })
        const digest = await writeManifest(stage, info)
        const check = await staging(scratch)
        await decryptFile(
          archive,
          join(check, 'store.dump'),
          binding(store, id),
          key,
          part,
        )
        await restore(check, check, observed.logicalSha256, store)
        return {
          ...observed,
          sha256: digest,
          path: await publishDirectory(stage, output, store + '-' + id),
        }
      } finally {
        key.fill(0)
      }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
export async function recoverPostgresBackup(
  bundle: string,
  expected: string,
  keyFile: string,
  output?: string,
  store: Store = 'postgres',
) {
  const bytes = readBounded(join(bundle, 'manifest.json'), 65536)
  if (
    createHash('sha256').update(bytes).digest('hex') !== sha256.parse(expected)
  )
    throw new Error('BACKUP_MANIFEST_MISMATCH')
  const info = manifest(store).parse(parseExactJson(bytes, 65536))
  const scratch = await staging(tmpdir())
  try {
    const key = await backupKey(keyFile)
    try {
      await decryptFile(
        join(bundle, 'database.gcm'),
        join(scratch, 'store.dump'),
        binding(store, info.id),
        key,
        info.database,
      )
    } finally {
      key.fill(0)
    }
    const stage = await staging(output ?? scratch)
    try {
      const migrations = await restore(
        scratch,
        stage,
        info.logicalSha256,
        store,
      )
      const result = {
        ...(store === 'postgres' ? migrations : {}),
        id: info.id,
        cutoff: info.cutoff,
        logicalSha256: info.logicalSha256,
      }
      if (!output) return result
      return {
        ...result,
        path: await publishDirectory(stage, output, 'offline-' + randomUUID()),
      }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
export async function drillPostgres(store: Store = 'postgres') {
  const scratch = await staging(tmpdir())
  try {
    const started = Date.now()
    const observed = await capture(scratch, store)
    const captured = Date.now()
    await restore(scratch, scratch, observed.logicalSha256, store)
    return {
      ...observed,
      captureMs: captured - started,
      restoreAndVerifyMs: Date.now() - captured,
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
