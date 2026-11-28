import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { PublisherClient } from '@blobbus/sdk'

// Start the shipped entry point with the existing durable store and the runtime logins.
export async function qualifyIntakeRestart({
  start,
  directory,
  manifestPath,
  store,
  ctx,
  bearer,
  next,
}) {
  const env = {
    BB_APP_MANIFEST_FILE: manifestPath,
    BB_APP_MANIFEST_SHA256: store.manifest.digest,
    BB_SCHEMA_DIR: fileURLToPath(
      new URL('../../../packages/config/schemas/', import.meta.url),
    ),
    BB_ADMISSION_POLICY_FILE: fileURLToPath(
      new URL(
        '../../../fixtures/gpu-v1/admission-policy.json',
        import.meta.url,
      ),
    ),
    BB_CONTEXT_ID: ctx,
    BB_BIND_HOST: '127.0.0.1',
    BB_PORT: '0',
    BB_REQUESTS_PER_SECOND: '100',
    BB_SUPERVISED: '1',
  }
  for (const [name, user] of [
    ['BB_PUBLISHER_DB_URL_FILE', 'bb_test_publisher'],
    ['BB_INTAKE_AUTH_DB_URL_FILE', 'bb_test_intake_auth'],
  ]) {
    const url = new URL('postgresql://' + user + '@localhost/postgres')
    url.searchParams.set('host', process.env.PGHOST)
    url.searchParams.set('port', process.env.PGPORT)
    env[name] = join(directory, user + '.url')
    await writeFile(env[name], url.href, { mode: 0o600, flag: 'wx' })
  }
  const child = fork(new URL('../dist/cli.js', import.meta.url), ['serve'], {
    env,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const done = once(child, 'exit')
  try {
    const [ready] = await Promise.race([
      once(child, 'message', { signal: globalThis.AbortSignal.timeout(60000) }),
      done.then(() => {
        throw new Error('PUBLISHER_EXITED_BEFORE_READY')
      }),
    ])
    assert.equal(ready.state, 'LISTENING')
    const origin = 'http://127.0.0.1:' + ready.port
    const response = await globalThis.fetch(origin + '/health/ready', {
      signal: globalThis.AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).state, 'READY')
    const readyMs = performance.now() - start
    const client = new PublisherClient(origin, bearer, store.manifest)
    const retried = await client.submit(next)
    assert.equal(retried.result, 'DUPLICATE')
    assert.equal(retried.eventId, next.expectedEventId)
    const continuedMs = performance.now() - start
    assert.ok(continuedMs <= 60000)
    const {
      rows: [row],
    } = await store.pool.query(
      'SELECT accepted_at,deadline_at FROM publisher.queue_items WHERE context_id=$1 AND event_id=$2',
      [ctx, Buffer.from(next.expectedEventId.slice(2), 'hex')],
    )
    assert.equal(retried.acceptedAt, row.accepted_at.toISOString())
    assert.equal(retried.deadlineAt, row.deadline_at.toISOString())
    if (process.env.BB_INTAKE_RESTART_EVIDENCE)
      await writeFile(
        process.env.BB_INTAKE_RESTART_EVIDENCE,
        JSON.stringify(
          {
            test: 'T-NFR-003',
            scope:
              'publisher HTTP intake process with healthy retained PostgreSQL',
            fault:
              'SIGKILL after durable admission commit and before HTTP response',
            recoveryEntry: 'apps/publisher/dist/cli.js serve',
            readyMs,
            continuedMs,
            limitMs: 60000,
            eventId: retried.eventId,
            retryResult: retried.result,
            retainedAcceptedAt: retried.acceptedAt,
            retainedDeadlineAt: retried.deadlineAt,
          },
          null,
          2,
        ) + '\n',
        { flag: 'wx' },
      )
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGTERM')
    await done
  }
}
