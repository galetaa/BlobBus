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
const manifest = snapshot.extend({
  format: z.literal('blobbus-postgres-backup-v1'),
  id: z.uuid(),
  database: encryptedFile,
})
const binding = (id: string) => 'blobbus-postgres-backup-v1/' + id + '/database'
async function capture(directory: string) {
  const { stdout } = await run('bash', [
    native,
    'capture',
    directory,
    directory,
  ]).catch(() => {
    throw new Error('POSTGRES_CAPTURE_FAILED')
  })
  return snapshot.parse(JSON.parse(stdout))
}
async function restore(dumpDir: string, target: string, expected: string) {
  const { stdout } = await run('bash', [
    native,
    'restore',
    dumpDir,
    target,
  ]).catch(() => {
    throw new Error('POSTGRES_RESTORE_FAILED')
  })
  const verified = z
    .strictObject({
      logicalSha256: sha256,
      publisherMigrationRequired: z.boolean(),
    })
    .parse(JSON.parse(stdout))
  if (verified.logicalSha256 !== expected)
    throw new Error('RESTORED_CONTENT_OR_PRIVILEGES_MISMATCH')
  await durable(join(target, 'data', 'pg_hba.conf'))
  await durable(join(target, 'data'))
  return verified.publisherMigrationRequired
}
export async function createPostgresBackup(output: string, keyFile: string) {
  const stage = await staging(output)
  try {
    const scratch = await staging(tmpdir())
    try {
      const key = await backupKey(keyFile)
      try {
        const observed = await capture(scratch),
          id = randomUUID(),
          archive = join(stage, 'database.gcm')
        const part = await encryptFile(
          join(scratch, 'store.dump'),
          archive,
          binding(id),
          key,
        )
        const info = manifest.parse({
          ...observed,
          format: 'blobbus-postgres-backup-v1',
          id,
          database: part,
        })
        const digest = await writeManifest(stage, info)
        const check = await staging(scratch)
        await decryptFile(
          archive,
          join(check, 'store.dump'),
          binding(id),
          key,
          part,
        )
        await restore(check, check, observed.logicalSha256)
        return {
          ...observed,
          sha256: digest,
          path: await publishDirectory(stage, output, 'postgres-' + id),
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
) {
  const bytes = readBounded(join(bundle, 'manifest.json'), 65536)
  if (
    createHash('sha256').update(bytes).digest('hex') !== sha256.parse(expected)
  )
    throw new Error('BACKUP_MANIFEST_MISMATCH')
  const info = manifest.parse(parseExactJson(bytes, 65536))
  const scratch = await staging(tmpdir())
  try {
    const key = await backupKey(keyFile)
    try {
      await decryptFile(
        join(bundle, 'database.gcm'),
        join(scratch, 'store.dump'),
        binding(info.id),
        key,
        info.database,
      )
    } finally {
      key.fill(0)
    }
    const stage = await staging(output ?? scratch)
    try {
      const publisherMigrationRequired = await restore(
        scratch,
        stage,
        info.logicalSha256,
      )
      const result = {
        publisherMigrationRequired,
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
export async function drillPostgres() {
  const scratch = await staging(tmpdir())
  try {
    const started = Date.now()
    const observed = await capture(scratch)
    const captured = Date.now()
    await restore(scratch, scratch, observed.logicalSha256)
    return {
      ...observed,
      captureMs: captured - started,
      restoreAndVerifyMs: Date.now() - captured,
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
