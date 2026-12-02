import { operatorCommandReport } from '../../../packages/ops/test/operator-command-report.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { claimHeads } from '../../reader/dist/delivery-claims.js'
import { rejectDelivery } from '../../reader/dist/delivery-outcomes.js'

export async function qualifyReplayCli({
  db,
  admin,
  ctx,
  subscription,
  base,
  account,
  temp,
  view,
  keyId,
  appId,
  evidence,
}) {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const exec = promisify(execFile)
  const sessionFile = join(temp, 'ops-session.json')
  const passFile = join(temp, 'login.json')
  const opts = {
    cwd: root,
    env: {
      ...process.env,
      BB_ENV: 'local-demo',
      BB_PUBLIC_ORIGIN: base,
      BB_OPS_SESSION_FILE: sessionFile,
    },
  }
  const run = async (...args) => {
    const { stdout } = await exec(
      process.execPath,
      ['packages/ops/src/operations-cli.ts', ...args],
      opts,
    )
    return JSON.parse(stdout)
  }
  async function fails(code, ...args) {
    await assert.rejects(
      run(...args),
      (e) => operatorCommandReport(e).code === code,
    )
  }
  // Use a second subscription so the Chromium recovery scenario keeps its own immutable receipt.
  let id
  for (let attempt = 1; attempt <= 10; attempt++) {
    const [d] = await claimHeads(db, ctx, subscription, randomUUID(), 1)
    assert.equal(d.attemptNumber, attempt)
    id = d.deliveryId
    await rejectDelivery(db, ctx, subscription, id, {
      leaseToken: d.leaseToken,
      reasonCode: 'LOCAL_STORAGE_ERROR',
    })
    if (attempt < 10)
      await admin.query(
        'UPDATE reader.deliveries SET next_attempt_at=clock_timestamp() WHERE id=$1',
        [id],
      )
  }
  await writeFile(passFile, JSON.stringify({ origin: base, ...account }), {
    mode: 0o600,
    flag: 'wx',
  })
  await chmod(passFile, 0o644)
  await fails(
    'INVALID_SECRET_FILE',
    'session',
    'login',
    '--credentials-file',
    passFile,
  )
  await chmod(passFile, 0o600)
  const login = JSON.parse(
    (
      await exec(
        'pnpm',
        [
          '--silent',
          'ops',
          '--',
          'session',
          'login',
          '--credentials-file',
          passFile,
        ],
        opts,
      )
    ).stdout,
  )
  assert.equal(login.state, 'AUTHENTICATED')
  const target = ['--subscription', subscription, '--delivery', id]
  const reason = ['--reason', 'RB-12 isolated retry']
  const previewPath =
    base +
    '/bff/v1/subscriptions/' +
    subscription +
    '/dlq/' +
    id +
    '/replay-preview'
  assert.equal((await view.request.get(previewPath)).status(), 403)
  await admin.query(
    'DELETE FROM control.delivery_grants WHERE principal_id=$1 AND subscription_id=$2',
    [keyId, subscription],
  )
  await fails('SCOPE_DENIED', 'deliveries', 'inspect', ...target)
  await admin.query(
    "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:read')",
    [keyId, appId, subscription],
  )
  const head = await run('deliveries', 'inspect', ...target, '--json')
  assert.equal(head.state, 'DLQ')
  assert.equal(head.totalAttempts, '10')
  assert.equal(head.lastFailure, 'LOCAL_STORAGE_ERROR')
  const plan = await run(
    'deliveries',
    'replay',
    ...target,
    ...reason,
    '--dry-run',
  )
  assert.equal(plan.expectedRevision, '0')
  assert.equal(plan.blocker, null)
  assert.match(plan.commandDigest, /^[a-f0-9]{64}$/)
  const submit = [
    'deliveries',
    'replay',
    ...target,
    ...reason,
    '--apply',
    '--expected-revision',
  ]
  await fails('REVISION_CONFLICT', ...submit, '1')
  assert.equal(
    (
      await admin.query(
        'SELECT count(*) FROM reader.delivery_replays WHERE delivery_id=$1',
        [id],
      )
    ).rows[0].count,
    '0',
  )
  const first = await run(...submit, '0', '--no-wait').catch((error) => {
    assert.equal(error.code, 7)
    const pending = JSON.parse(error.stdout)
    assert.equal(pending.status, 'PENDING')
    return pending
  })
  assert.equal(first.previousGeneration, 0)
  const retry = await run(...submit, '0', '--wait')
  assert.equal(retry.status, 'SUCCEEDED')
  assert.equal(retry.operationId, first.operationId)
  let result = first
  for (let n = 0; result.status === 'PENDING' && n < 20; n++) {
    await delay(350)
    result = await run('operation', 'get', '--id', first.operationId, '--json')
  }
  assert.equal(result.status, 'SUCCEEDED')
  assert.equal(result.result.replayGeneration, 1)
  const lateRetry = await run(...submit, '0')
  assert.equal(lateRetry.operationId, first.operationId)
  const after = await run('deliveries', 'inspect', ...target)
  assert.equal(after.state, 'RETRY')
  assert.equal(after.generation, 1)
  assert.equal(after.blocker, 'REPLAY_BLOCKED')
  assert.equal((await run('session', 'logout')).state, 'LOGGED_OUT')
  if (evidence)
    await writeFile(
      join(evidence, 'delivery-replay-cli.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_OPERATOR_CLI',
          operationId: first.operationId,
          deliveryId: id,
          subscriptionId: subscription,
          eventId: head.eventId,
          totalAttempts: head.totalAttempts,
          before: head.state,
          after: after.state,
          previousGeneration: head.generation,
          replayGeneration: after.generation,
          stalePreview: 'REVISION_CONFLICT',
          wrongSubscriptionGrant: 'SCOPE_DENIED',
          duplicateReceipts: [retry.operationId, lateRetry.operationId],
          status: result.status,
        },
        null,
        2,
      ) + '\n',
    )
}
