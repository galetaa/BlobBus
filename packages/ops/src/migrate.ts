import {
  localMigrationPool,
  checkMigrationOwner,
} from '@blobbus/db/local-migration'
import { migrateStore } from '@blobbus/db/migrations'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { storage, verifyRoleFile } from './storage.ts'
import { Failure, run, type Exit } from './profile.ts'

function migrationError(error: unknown): { status: Exit; code: string } {
  const pgCode = (error as NodeJS.ErrnoException | undefined)?.code
  if (
    error instanceof Error &&
    ['MIGRATION_INCOMPATIBLE', 'MIGRATION_DOWNGRADE_UNSUPPORTED'].includes(
      error.message,
    )
  )
    return { status: 6, code: 'MIGRATION_INCOMPATIBLE' }
  if (
    pgCode === '42501' ||
    pgCode?.startsWith('28') ||
    (error instanceof Error && error.message === 'MIGRATION_OWNER_REQUIRED')
  )
    return { status: 3, code: 'MIGRATION_OWNER_REQUIRED' }
  if (pgCode === '55P03') return { status: 4, code: 'MIGRATION_LOCK_BUSY' }
  if (pgCode?.startsWith('42') || pgCode?.startsWith('23'))
    return { status: 5, code: 'DATABASE_PRECONDITION_FAILED' }
  return { status: 4, code: 'MIGRATION_DEPENDENCY_UNAVAILABLE' }
}

await run('db:migrate', async ({ config }) => {
  const state = storage(config.profile)
  const installationFile = join(state.credentials, 'migrator.url')
  const path =
    process.env.BB_MIGRATION_DB_URL_FILE ??
    (existsSync(installationFile)
      ? await verifyRoleFile(state, 'migrator')
      : undefined)
  if (!path) throw new Failure(3, 'MIGRATION_CREDENTIAL_REQUIRED')
  let pool
  try {
    pool = localMigrationPool(
      path,
      ['testnet', 'prod-like', 'course-demo'].includes(config.profile),
      process.env.BB_MIGRATION_TLS_CA_FILE,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Failure(4, 'MIGRATION_FILE_UNAVAILABLE')
    throw new Failure(2, 'INVALID_MIGRATION_CONFIGURATION')
  }
  const stores: {
    store: string
    previousVersion: number
    version: number
    applied: number
  }[] = []
  let stage: string = 'authorization'
  try {
    await checkMigrationOwner(pool)
    for (const store of ['control', 'publisher', 'reader'] as const) {
      stage = store
      stores.push({ store, ...(await migrateStore(pool, store)) })
    }
    return { status: 0, data: { stores } }
  } catch (error) {
    const { status, code } = migrationError(error)
    return { status, data: { code, stage, stores } }
  } finally {
    await pool.end()
  }
})
