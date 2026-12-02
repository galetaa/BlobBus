import { telemetryFromEnvironment } from '@blobbus/observability/telemetry'
import { publisherCollector } from '@blobbus/observability/collectors'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import { waitForHttpShutdown } from '@blobbus/config/http-lifecycle'
import { runArchive } from '@blobbus/archive/worker'
import { publisherBlob } from './archive.js'
import pg from 'pg'
import { address } from '@blobbus/protocol'
import { provisionSender } from './sender-account.js'
import { qualifiedSources } from '@blobbus/chain'
import { investigateNonce, recordNonceEvidence } from './nonce-investigation.js'
import {
  auditAllRecoveryCosts,
  auditRecoveryBudget,
} from './recovery-budget.js'
import { runDispatch } from './worker-cli.js'
import { readApplication, readBounded } from '@blobbus/config/files'
import { parseExactJson } from '@blobbus/config'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { z } from 'zod'
import { admissionPolicy, provisionContext } from './policy.js'
import { AdmissionStore } from './admission.js'
import { ApiKeyAuth } from './auth.js'
import { publisherServer } from './server.js'

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error('MISSING_CONFIGURATION')
  return v
}
function pool(name: string) {
  return new pg.Pool({
    connectionString: readBounded(env(name), 16384).toString('utf8').trim(),
    max: 8,
    connectionTimeoutMillis: 5000,
  })
}
async function main() {
  const action = process.argv[2]
  const manifest = readApplication(
    env('BB_APP_MANIFEST_FILE'),
    env('BB_APP_MANIFEST_SHA256'),
    env('BB_SCHEMA_DIR'),
  )
  if (action === 'archive-tick' || action === 'archive-worker') {
    const db = pool('BB_PUBLISHER_DB_URL_FILE')
    try {
      await verifyStore(db, 'publisher')
      const ctx = z.uuid().parse(env('BB_CONTEXT_ID'))
      await runArchive(
        db,
        'publisher',
        ctx,
        manifest,
        env,
        action === 'archive-worker',
        (id) => publisherBlob(db, ctx, id),
      )
    } finally {
      await db.end()
    }
    return
  }
  if (
    [
      'investigate-nonce',
      'record-nonce-evidence',
      'audit-recovery-budget',
      'audit-recovery-budget-all',
    ].includes(action ?? '')
  ) {
    const db = pool('BB_PUBLISHER_DB_URL_FILE')
    try {
      await verifyStore(db, 'publisher')
      const source = qualifiedSources(manifest, env)
      await source.checkDeployment()
      const contextId = z.uuid().parse(env('BB_CONTEXT_ID'))
      const accountId = z.uuid().parse(env('BB_SIGNER_ACCOUNT_ID'))
      if (
        action === 'audit-recovery-budget' ||
        action === 'audit-recovery-budget-all'
      ) {
        const options = {
          from: process.env.BB_AUDIT_FROM_NONCE,
          limit: process.env.BB_AUDIT_PAGE_SIZE,
          anchorHash: process.env.BB_AUDIT_BLOCK_HASH,
          anchorNumber: process.env.BB_AUDIT_BLOCK_NUMBER,
        }
        const audit =
          action === 'audit-recovery-budget'
            ? await auditRecoveryBudget(
                db,
                source.rpc,
                manifest,
                contextId,
                accountId,
                source.firstScanBlock,
                options,
              )
            : await auditAllRecoveryCosts(
                db,
                source.rpc,
                manifest,
                contextId,
                accountId,
                source.firstScanBlock,
                options,
                (line) =>
                  new Promise<void>((resolve, reject) =>
                    process.stdout.write(line, (err) =>
                      err ? reject(err) : resolve(),
                    ),
                  ),
              )
        console.log(
          JSON.stringify({
            ...audit,
            sourceId: source.sourceId,
            genesisHash: source.genesisHash,
          }),
        )
        if (audit.needsReview || audit.pausedReason) process.exitCode = 6
        return
      }
      const result = await investigateNonce(
        db,
        source.rpc,
        manifest,
        contextId,
        accountId,
        source.firstScanBlock,
        process.env.BB_INVESTIGATE_NONCE,
      )
      const record =
        action === 'record-nonce-evidence'
          ? await recordNonceEvidence(
              db,
              result,
              source.sourceId,
              source.genesisHash,
            )
          : undefined
      console.log(
        JSON.stringify({
          ...result,
          pausedReason: record?.pausedReason ?? result.pausedReason,
          record,
          genesisHash: source.genesisHash,
          sourceId: source.sourceId,
        }),
      )
      if (result.state === 'UNEXPECTED_NONCE_CONSUMED' || result.pausedReason)
        process.exitCode = 6
    } finally {
      await db.end()
    }
    return
  }
  const config = admissionPolicy(
    manifest,
    parseExactJson(readBounded(env('BB_ADMISSION_POLICY_FILE'), 8192), 8192),
  )
  if (action === 'provision') {
    const db = pool('BB_MIGRATION_DB_URL_FILE')
    try {
      await migrateStore(db, 'publisher')
      const contextId = await provisionContext(
        db,
        manifest,
        config,
        env('BB_DEPLOYMENT_START_BLOCK'),
      )
      console.log(
        JSON.stringify({ contextId, policyVersion: config.policy.version }),
      )
    } finally {
      await db.end()
    }
    return
  }
  const ctx = z.uuid().parse(env('BB_CONTEXT_ID'))
  if (action === 'provision-sender') {
    const db = pool('BB_MIGRATION_DB_URL_FILE')
    try {
      const accountId = await provisionSender(
        db,
        ctx,
        address(env('BB_PAYER_ADDRESS')),
        env('BB_INITIAL_NONCE'),
        env('BB_TOTAL_BUDGET_WEI'),
        process.env.BB_DISPATCH_FEES_FILE
          ? readDispatchFees(
              process.env.BB_DISPATCH_FEES_FILE,
              process.env.BB_DISPATCH_FEES_SHA256,
            )
          : undefined,
      )
      console.log(JSON.stringify({ accountId }))
    } finally {
      await db.end()
    }
    return
  }
  if (
    action === 'dispatch-tick' ||
    action === 'dispatch-worker' ||
    action === 'replace-fees'
  ) {
    const db = pool('BB_PUBLISHER_DB_URL_FILE')
    try {
      await verifyStore(db, 'publisher')
      await runDispatch(db, ctx, manifest, config, action, env)
    } finally {
      await db.end()
    }
    return
  }
  if (action !== 'serve') throw new Error('INVALID_ARGUMENTS')
  const db = pool('BB_PUBLISHER_DB_URL_FILE'),
    auth = pool('BB_INTAKE_AUTH_DB_URL_FILE')
  try {
    await verifyStore(db, 'publisher')
    const app = publisherServer(
      new AdmissionStore(db, ctx, manifest, config),
      new ApiKeyAuth(auth),
      Number(env('BB_REQUESTS_PER_SECOND')),
      process.env.BB_POLICY_SERVICE_KEY_FILE
        ? readBounded(env('BB_POLICY_SERVICE_KEY_FILE'), 128)
            .toString('ascii')
            .trim()
        : undefined,
      telemetryFromEnvironment('publisher', publisherCollector(db, ctx)),
    )
    const port = z.coerce
      .number()
      .int()
      .min(process.send ? 0 : 1)
      .max(65535)
      .parse(env('BB_PORT'))
    try {
      await app.listen({ host: env('BB_BIND_HOST'), port })
      await waitForHttpShutdown(app.server, () => app.close())
    } finally {
      await app.close()
    }
  } finally {
    await Promise.all([db.end(), auth.end()])
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
      ? error.message
      : 'PUBLISHER_STARTUP_FAILED',
  )
  process.exitCode = 1
})
