import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { URL, fileURLToPath } from 'node:url'
import process from 'node:process'
import { testDatabaseUrl } from '../../../packages/db/test/connection.mjs'
export async function draftProcess(t, { file, manifestPath, digest, scopes }) {
  const resolve = (path) => fileURLToPath(new URL(path, import.meta.url))
  const key = randomBytes(32).toString('hex')
  const reserve = createServer()
  reserve.listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = reserve.address().port
  await new Promise((done) => reserve.close(done))
  const origin = 'http://127.0.0.1:' + port
  async function secret(name, value) {
    const path = join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, name)
    await writeFile(path, value, { flag: 'wx', mode: 0o600 })
    return path
  }
  const env = {
    PATH: process.env.PATH,
    BB_BIND_HOST: '127.0.0.1',
    BB_PORT: String(port),
    BB_JOB_SERVICE_SCOPES: scopes.join(','),
    BB_JOB_SERVICE_KEY_FILE: await secret('producer-key', key),
    BB_DRAFT_CURSOR_KEY_FILE: await secret(
      'cursor-key',
      randomBytes(32).toString('hex'),
    ),
    BB_JOB_AUTH_DB_URL_FILE: await secret(
      'auth-url',
      testDatabaseUrl('bb_test_job_auth'),
    ),
  }
  let child
  async function start() {
    child = spawn(
      process.execPath,
      [
        resolve('../../demo-producer/dist/cli.js'),
        'serve',
        '--db',
        file,
        '--manifest',
        manifestPath,
        '--sha256',
        digest,
        '--schemas',
        resolve('../../../packages/config/schemas/'),
        '--pending-limit',
        '64',
      ],
      { env, stdio: 'ignore' },
    )
    await once(child, 'spawn')
    for (let i = 0; i < 100; i++) {
      assert.equal(child.exitCode, null, 'Producer CLI exited during startup')
      try {
        const response = await globalThis.fetch(origin + '/v1/jobs/drafts', {
          signal: globalThis.AbortSignal.timeout(500),
        })
        await response.arrayBuffer()
        return
      } catch {
        await delay(40)
      }
    }
    throw new Error('Producer CLI did not bind its loopback port')
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const done = once(child, 'exit')
    child.kill('SIGTERM')
    const [code] = await done
    assert.equal(code, 0)
  }
  t.after(stop)
  await start()
  return {
    key,
    origin,
    restart: async () => {
      await stop()
      await start()
    },
  }
}
