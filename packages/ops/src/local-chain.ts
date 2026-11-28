import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { chainEnvironment } from './configuration.ts'
import type { LocalProcesses } from './local-processes.ts'
import { Failure, root, type Loaded } from './profile.ts'
import { storage, verifyRoleFile } from './storage.ts'

const exec = promisify(execFile)
const reader = resolve(root, 'apps/reader/dist/cli.js')
const publisher = resolve(root, 'apps/publisher/dist/cli.js')

async function provision(file: string, env: NodeJS.ProcessEnv, code: string) {
  try {
    const result = await exec(process.execPath, [file, 'provision'], {
      env,
      cwd: root,
      timeout: 45000,
      maxBuffer: 65536,
    })
    return z.object({ contextId: z.uuid() }).parse(JSON.parse(result.stdout))
      .contextId
  } catch {
    throw new Failure(5, code)
  }
}
async function healthy(origin: string) {
  try {
    const res = await fetch(origin + '/health/ready', {
      redirect: 'error',
      signal: AbortSignal.timeout(6500),
    })
    if (
      res.status === 200 &&
      z.object({ state: z.literal('READY') }).safeParse(await res.json())
        .success
    )
      return
    await res.body?.cancel().catch(() => {})
  } catch {
    /* Report only the role-level failure. */
  }
  throw new Failure(4, 'CHAIN_SERVICE_UNREADY')
}
export async function startChainServices(
  { config, directory }: Loaded,
  state: ReturnType<typeof storage>,
  common: NodeJS.ProcessEnv,
  services: LocalProcesses,
  firstScanBlock: string | null,
) {
  if (config.chain.mode === 'fixture') return
  if (config.chain.mode !== 'local-electra' || firstScanBlock === null)
    throw new Failure(2, 'PRIVATE_ELECTRA_REQUIRED')
  const owner = await verifyRoleFile(state, 'migrator')
  const auth = await verifyRoleFile(state, 'intake_auth')
  const pins = chainEnvironment(config.chain, directory, 'local-electra')
  const policy = resolve(directory, config.admissionPolicy)
  const publisherContextId = await provision(
    publisher,
    {
      ...common,
      BB_MIGRATION_DB_URL_FILE: owner,
      BB_DEPLOYMENT_START_BLOCK: firstScanBlock,
      BB_ADMISSION_POLICY_FILE: policy,
    },
    'PUBLISHER_PROVISION_FAILED',
  )
  const readerContextId = await provision(
    reader,
    { ...common, ...pins, BB_MIGRATION_DB_URL_FILE: owner },
    'READER_PROVISION_FAILED',
  )
  const publisherOrigin = await services.http(
    'publisher',
    publisher,
    ['serve'],
    {
      ...common,
      BB_PORT: '0',
      BB_PUBLISHER_DB_URL_FILE: await verifyRoleFile(state, 'publisher'),
      BB_INTAKE_AUTH_DB_URL_FILE: auth,
      BB_CONTEXT_ID: publisherContextId,
      BB_ADMISSION_POLICY_FILE: policy,
      BB_REQUESTS_PER_SECOND: '100',
    },
  )
  const readerEnv = {
    ...common,
    ...pins,
    BB_READER_CONTEXT_ID: readerContextId,
    BB_READER_DB_URL_FILE: await verifyRoleFile(state, 'reader'),
  }
  const readerOrigin = await services.http('reader', reader, ['serve'], {
    ...readerEnv,
    BB_DELIVERY_AUTH_DB_URL_FILE: auth,
    BB_PORT: '0',
  })
  await services.wait(
    Promise.all([healthy(publisherOrigin), healthy(readerOrigin)]),
  )
  const archives: NodeJS.ProcessEnv = {}
  for (const name of [
    'BB_ARCHIVE_CONFIG_FILE',
    'BB_ARCHIVE_CREDENTIAL_FILE',
    'BB_ARCHIVE_SECONDARY_CONFIG_FILE',
    'BB_ARCHIVE_SECONDARY_CREDENTIAL_FILE',
    'BB_BLOB_SOURCE_ORDER',
  ]) {
    const value = process.env[name]
    if (value !== undefined)
      archives[name] = name.endsWith('_FILE') ? resolve(value) : value
  }
  await services.worker('reader-worker', reader, ['worker'], {
    ...readerEnv,
    ...archives,
  })
  return { publisherOrigin, readerOrigin, publisherContextId, readerContextId }
}
