import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import pg from 'pg'
import { readApplication } from '@blobbus/config/files'
import { qualifiedSources } from '@blobbus/chain'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import {
  claimSender,
  provisionSender,
} from '../../../apps/publisher/dist/sender-account.js'
import { DispatchStore } from '../../../apps/publisher/dist/dispatch-store.js'
import { dispatchTick, reconcileSenderStartup } from '../../../apps/publisher/dist/dispatch-worker.js'
import { root } from '../src/profile.ts'
const exec = promisify(execFile)
const recovery = join(root, 'packages/ops/src/recovery-cli.ts')
async function recover(args, env) {
  return JSON.parse(
    (
      await exec(process.execPath, [recovery, 'postgres', ...args], {
        env: { PATH: process.env.PATH, ...env },
        timeout: 120000,
      })
    ).stdout,
  )
}
export async function backupBeforeDispatch(state, base, profile, ctx) {
  const key = join(base, 'stale.key'),
    pass = join(base, 'stale.pgpass')
  await writeFile(key, randomBytes(32).toString('hex'), {
    mode: 0o600,
    flag: 'wx',
  })
  const pw = await readFile(
    join(state.credentials, 'roles', 'migrator'),
    'utf8',
  )
  assert.match(pw, /^[a-f0-9]{64}$/)
  await writeFile(pass, '*:5432:blobbus:bb_install_migrator:' + pw + '\n', {
    mode: 0o600,
    flag: 'wx',
  })
  const db = new pg.Pool({
    connectionString: await readFile(
      join(state.credentials, 'migrator.url'),
      'utf8',
    ),
  })
  let account
  try {
    account = await provisionSender(
      db,
      ctx,
      profile.publisherSender.payer,
      profile.publisherSender.initialNonce,
      profile.publisherSender.totalBudgetWei,
    )
    assert.equal(
      (await db.query('SELECT count(*)::text AS n FROM publisher.tx_attempts'))
        .rows[0].n,
      '0',
    )
  } finally {
    await db.end()
  }
  const copy = await recover(['create', '--output', base, '--key-file', key], {
    PGHOST: state.socket,
    PGUSER: 'bb_install_migrator',
    PGDATABASE: 'blobbus',
    PGPASSFILE: pass,
  })
  return {
    copy,
    key,
    account,
    appsDir: join(state.directory, 'apps'),
    originalPublisherDsnFile: join(state.credentials, 'publisher.url'),
  }
}
export async function inspectAfterInclusion(
  early,
  base,
  profile,
  ctx,
  publication,
) {
  const started = Date.now()
  const offline = await recover(
    [
      'restore',
      '--key-file',
      early.key,
      '--sha256',
      early.copy.sha256,
      '--bundle',
      early.copy.path,
      '--output',
      base,
    ],
    {},
  )
  const dir = await mkdtemp(join(base, 'peer-')),
    hba = join(dir, 'hba'),
    ident = join(dir, 'ident')
  const osUser = userInfo().username
  assert.match(osUser, /^[a-zA-Z_][a-zA-Z0-9_-]*$/)
  await writeFile(
    hba,
    'local bb_drill bb_restore_admin,bb_recovered_publisher,bb_recovered_reader,bb_recovered_auth peer map=drill\n',
    { mode: 0o600 },
  )
  await writeFile(
    ident,
    'drill ' +
      osUser +
      ' bb_restore_admin\ndrill ' +
      osUser +
      ' bb_recovered_publisher\ndrill ' +
      osUser +
      ' bb_recovered_reader\ndrill ' +
      osUser +
      ' bb_recovered_auth\n',
    { mode: 0o600 },
  )
  const bin = (await exec('pg_config', ['--bindir'])).stdout.trim()
  const postgres = spawn(
    join(bin, 'postgres'),
    [
      '-D',
      join(offline.path, 'data'),
      '-k',
      dir,
      '-c',
      'hba_file=' + hba,
      '-c',
      'ident_file=' + ident,
    ],
    { stdio: 'ignore' },
  )
  const closed = once(postgres, 'exit')
  try {
    const connection = { host: dir, port: 5432, database: 'bb_drill' }
    const admin = new pg.Pool({ ...connection, user: 'bb_restore_admin' })
    try {
      for (let i = 0; ; i++) {
        try {
          await admin.query('SELECT 1')
          break
        } catch (err) {
          if (postgres.exitCode !== null || i >= 60) throw err
          await delay(100)
        }
      }
      await admin.query(
        'CREATE ROLE bb_recovered_publisher LOGIN IN ROLE bb_publisher; CREATE ROLE bb_recovered_reader LOGIN IN ROLE bb_reader; CREATE ROLE bb_recovered_auth LOGIN IN ROLE bb_intake_auth',
      )
    } finally {
      await admin.end()
    }
    const db = new pg.Pool({ ...connection, user: 'bb_recovered_publisher' })
    try {
      const dsn = join(dir, 'runtime.url')
      await writeFile(
        dsn,
        'postgresql://bb_recovered_publisher@localhost/bb_drill?host=' +
          encodeURIComponent(dir),
        { mode: 0o600 },
      )
      const env = {
        PATH: process.env.PATH,
        BB_APP_MANIFEST_FILE: profile.application.manifest,
        BB_APP_MANIFEST_SHA256: profile.application.sha256,
        BB_SCHEMA_DIR: profile.application.schemas,
        BB_CONTEXT_ID: ctx,
        BB_SIGNER_ACCOUNT_ID: early.account,
        BB_PUBLISHER_DB_URL_FILE: dsn,
        BB_EL_URL_FILE: profile.chain.executionUrlFile,
        BB_CL_URL_FILE: profile.chain.beaconUrlFile,
        BB_DEPLOYMENT_MANIFEST_FILE: profile.chain.deployment,
        BB_DEPLOYMENT_MANIFEST_SHA256: profile.chain.sha256,
        BB_RPC_SOURCE_ID: 'isolated-stale-backup',
      }
      const app = readApplication(
        profile.application.manifest,
        profile.application.sha256,
        profile.application.schemas,
      )
      const source = qualifiedSources(app, (k) => env[k])
      const lease = await claimSender(db, early.account, randomUUID(), 60000)
      assert(lease)
      const config = (
        await db.query(
          'SELECT config_digest FROM publisher.admission_counters WHERE context_id=$1',
          [ctx],
        )
      ).rows[0].config_digest.toString('hex')
      const network = {
        ...source,
        rpc: (method, params) => {
          assert(
            [
              'eth_getTransactionCount',
              'eth_chainId',
              'eth_getBlockByNumber',
              'eth_getCode',
            ].includes(method),
            'unexpected recovery RPC ' + method,
          )
          return source.rpc(method, params)
        },
        sign: () => assert.fail('signing during recovery'),
        payer: profile.publisherSender.payer,
        fees: readDispatchFees(profile.publisherSender.feesFile),
      }
      const restored = new DispatchStore(db, ctx, app, config)
      assert.equal(await reconcileSenderStartup(restored, lease, network), false)
      // The backup predates dispatch and contains the pending manual flush.
      // Its receipt reports the halt before subsequent ticks report the account state.
      assert.deepEqual(await dispatchTick(restored, lease, network), {
        state: 'BLOCKED',
        reason: 'UNEXPECTED_NONCE_CONSUMED',
      })
      assert.equal(
        (await dispatchTick(restored, lease, network)).state,
        'UNEXPECTED_NONCE_CONSUMED',
      )
      async function halted(action, extraEnv = {}) {
        try {
          await exec(
            process.execPath,
            [join(root, 'apps/publisher/dist/cli.js'), action],
            { env: { ...env, ...extraEnv }, timeout: 30000 },
          )
        } catch (error) {
          assert.equal(error.code, 6, error.stderr)
          return action === 'audit-recovery-budget-all'
            ? error.stdout
            : JSON.parse(error.stdout)
        }
        assert.fail('missing recovery halt')
      }
      const inspection = await halted('investigate-nonce')
      const report = await halted('record-nonce-evidence')
      assert.deepEqual(report.evidence, inspection.evidence)
      assert.deepEqual(
        (await halted('record-nonce-evidence')).record,
        report.record,
      )
      assert.equal(report.pausedReason, 'UNEXPECTED_NONCE_CONSUMED')
      assert.equal(
        report.evidence.transactionHash,
        publication.occurrence.transactionHash,
      )
      assert.equal(report.evidence.blockHash, publication.occurrence.blockHash)
      assert.equal(report.evidence.destination, app.domain.verifyingContract)
      assert.equal(report.evidence.receiptStatus, 'SUCCESS')
      assert.equal(report.evidence.blobVersionedHashes.length, 1)
      const {
        rows: [saved],
      } = await db.query(
        `SELECT next_nonce,paused_reason,
        (SELECT count(*)::text FROM publisher.recovery_nonce_observations) evidence_rows, (SELECT count(*)::text FROM publisher.tx_attempts) attempts,(SELECT count(*)::text FROM publisher.budget_ledger) AS ledger_entries
        FROM publisher.signer_accounts WHERE id=$1`,
        [early.account],
      )
      assert.deepEqual(saved, {
        next_nonce: '0',
        paused_reason: 'UNEXPECTED_NONCE_CONSUMED',
        evidence_rows: '1',
        attempts: '0',
        ledger_entries: '0',
      })
      const { replayMissingBlob } = await import('./stale-reader-drill.mjs')
      const reader = await replayMissingBlob(
        connection,
        dir,
        { ...env, appId: app.appId },
        report,
        publication,
        process.env.BB_TEST_DR_FINALIZED === '1'
          ? {
              base,
              key: early.key,
              appsDir: early.appsDir,
              consumer: profile.consumer,
            }
          : undefined,
      )
      let budgetAudit, originalBudgetAudit, completeAudit
      if (process.env.BB_TEST_DR_FINALIZED === '1') {
        budgetAudit = await halted('audit-recovery-budget')
        assert.equal(budgetAudit.initialNonce, '0')
        assert.equal(budgetAudit.finalizedNonce, '1')
        assert.equal(budgetAudit.nextPageNonce, null)
        assert.equal(budgetAudit.entries.length, 1)
        const [entry] = budgetAudit.entries
        assert.equal(entry.status, 'UNKNOWN_TRANSACTION')
        assert.equal(entry.transactionHash, report.evidence.transactionHash)
        assert.equal(entry.blockHash, reader.occurrence.blockHash)
        assert.equal(entry.actualWei, publication.settlement.finalizedWei)
        assert.equal(budgetAudit.pageUnattributedWei, entry.actualWei)
        assert.equal(budgetAudit.budget.finalizedWei, '0')
        assert.equal(budgetAudit.budget.reservedWei, '0')
        assert.equal(budgetAudit.budget.countersMatch, true)
        assert.equal(budgetAudit.needsReview, true)
        const stream = await halted('audit-recovery-budget-all', {
          BB_AUDIT_BLOCK_HASH: budgetAudit.anchorHash,
          BB_AUDIT_BLOCK_NUMBER: budgetAudit.anchorNumber,
        })
        const lines = stream.trimEnd().split('\n')
        assert.equal(lines.length, 2)
        assert.equal(
          JSON.parse(lines[0]).page.entries[0].transactionHash,
          entry.transactionHash,
        )
        completeAudit = JSON.parse(lines[1])
        assert.equal(completeAudit.kind, 'END')
        assert.equal(completeAudit.entries, '1')
        assert.equal(
          completeAudit.pagesSha256,
          createHash('sha256')
            .update(lines[0] + '\n')
            .digest('hex'),
        )
        assert.equal(completeAudit.unattributedWei, entry.actualWei)
        assert.equal(reader.occurrence.finalized, true)
        originalBudgetAudit = JSON.parse(
          (
            await exec(
              process.execPath,
              [
                join(root, 'apps/publisher/dist/cli.js'),
                'audit-recovery-budget',
              ],
              {
                env: {
                  ...env,
                  BB_PUBLISHER_DB_URL_FILE: early.originalPublisherDsnFile,
                  BB_AUDIT_BLOCK_NUMBER: budgetAudit.anchorNumber,
                  BB_AUDIT_BLOCK_HASH: budgetAudit.anchorHash,
                },
                timeout: 30000,
              },
            )
          ).stdout,
        )
        assert.equal(originalBudgetAudit.entries[0].status, 'MATCHED')
        assert.equal(originalBudgetAudit.entries[0].signedContextId, ctx)
        assert.equal(
          originalBudgetAudit.pageMatchedContextWei,
          publication.settlement.finalizedWei,
        )
        assert.equal(originalBudgetAudit.needsReview, false)
      }
      return {
        reader,
        budgetAudit,
        originalBudgetAudit,
        completeAudit,
        backupManifestSha256: early.copy.sha256,
        cutoff: early.copy.cutoff,
        incidentAt: new Date(started).toISOString(),
        recoveryPointAgeMs: started - Date.parse(early.copy.cutoff),
        restoreAndInvestigateMs: Date.now() - started,
        local: saved,
        report,
      }
    } finally {
      await db.end()
    }
  } finally {
    if (postgres.exitCode === null && postgres.signalCode === null)
      postgres.kill('SIGINT')
    await closed
  }
}
