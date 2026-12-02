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

async function provision(
  file: string,
  env: NodeJS.ProcessEnv,
  code: string,
  action: 'provision' | 'provision-sender' = 'provision',
) {
  try {
    const result = await exec(process.execPath, [file, action], {
      env,
      cwd: root,
      timeout: 45000,
      maxBuffer: 65536,
    })
    const report: unknown = JSON.parse(result.stdout)
    return action === 'provision'
      ? z.object({ contextId: z.uuid() }).parse(report).contextId
      : z.object({ accountId: z.uuid() }).parse(report).accountId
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
  policyKey?: string,
  readerControlKey?: string,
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
      ...(policyKey ? { BB_POLICY_SERVICE_KEY_FILE: policyKey } : {}),
      BB_REQUESTS_PER_SECOND: '100',
    },
  )
  const readerEnv = {
    ...common,
    ...pins,
    BB_READER_CONTEXT_ID: readerContextId,
    BB_READER_DB_URL_FILE: await verifyRoleFile(state, 'reader'),
  }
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
  const readerOrigin = await services.http('reader', reader, ['serve'], {
    ...readerEnv,
    ...(readerControlKey
      ? {
          BB_READER_CONTROL_KEY_FILE: readerControlKey,
          BB_RETRIEVAL_ALLOWED_SOURCES:
            archives.BB_BLOB_SOURCE_ORDER ??
            [
              'network',
              ...(archives.BB_ARCHIVE_CONFIG_FILE ? ['archive/s3'] : []),
              ...(archives.BB_ARCHIVE_SECONDARY_CONFIG_FILE
                ? ['archive/secondary']
                : []),
            ].join(','),
        }
      : {}),
    BB_DELIVERY_AUTH_DB_URL_FILE: auth,
    BB_PORT: '0',
  })
  await services.wait(
    Promise.all([healthy(publisherOrigin), healthy(readerOrigin)]),
  )
  await services.worker('reader-worker', reader, ['worker'], {
    ...readerEnv,
    ...archives,
  })
  if (archives.BB_ARCHIVE_CONFIG_FILE && process.env.BB_ARCHIVE_WRITER_KEY_FILE) {
    const writer = {
      ...common, ...pins, BB_ARCHIVE_CONFIG_FILE: archives.BB_ARCHIVE_CONFIG_FILE,
      BB_ARCHIVE_WRITER_KEY_FILE: resolve(process.env.BB_ARCHIVE_WRITER_KEY_FILE),
    }
    await services.worker('reader-archive', reader, ['archive-worker'], {
      ...writer, BB_READER_CONTEXT_ID: readerContextId, BB_READER_DB_URL_FILE: readerEnv.BB_READER_DB_URL_FILE,
    })
    await services.worker('publisher-archive', publisher, ['archive-worker'], {
      ...writer, BB_CONTEXT_ID: publisherContextId, BB_PUBLISHER_DB_URL_FILE: await verifyRoleFile(state, 'publisher'),
    })
  }
  const sender = config.publisherSender
  if (sender) {
    const senderEnv = {
      ...common,
      BB_CONTEXT_ID: publisherContextId,
      BB_ADMISSION_POLICY_FILE: policy,
      BB_DISPATCH_FEES_FILE: resolve(directory, sender.feesFile),
      BB_DISPATCH_FEES_SHA256: sender.feesSha256,
    }
    const accountId = await provision(
      publisher,
      {
        ...senderEnv,
        BB_MIGRATION_DB_URL_FILE: owner,
        BB_PAYER_ADDRESS: sender.payer,
        BB_INITIAL_NONCE: sender.initialNonce,
        BB_TOTAL_BUDGET_WEI: sender.totalBudgetWei,
      },
      'SENDER_PROVISION_FAILED',
      'provision-sender',
    )
    await services.worker('publisher-sender', publisher, ['dispatch-worker'], {
      ...senderEnv,
      ...pins,
      BB_PUBLISHER_DB_URL_FILE: await verifyRoleFile(state, 'publisher'),
      BB_SIGNER_ACCOUNT_ID: accountId,
      BB_PAYER_KEY_FILE: resolve(directory, sender.payerKeyFile),
    })
  }
  return { publisherOrigin, readerOrigin, publisherContextId, readerContextId }
}
