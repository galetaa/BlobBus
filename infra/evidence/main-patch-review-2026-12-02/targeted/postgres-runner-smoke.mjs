import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'

const exec = promisify(execFile)
test('current repository TCP runner authenticates via SCRAM and verified TLS with pg_stat_statements', async () => {
  assert.equal(process.env.BB_TEST_PG_TRANSPORT, 'tcp')
  assert.equal(process.env.PGREQUIREAUTH, 'scram-sha-256')
  assert.equal(process.env.PGPASSWORD, undefined)
  assert.equal(process.env.BB_PG_RESTORE_TRANSPORT, 'tcp')
  const { stdout } = await exec('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1', '-c',
    'CREATE EXTENSION pg_stat_statements; SHOW server_version_num; SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid(); SELECT count(*) >= 1 FROM pg_stat_statements;'], {
    env: { ...process.env, PGHOST: 'localhost', PGSSLMODE: 'verify-full', PGSSLROOTCERT: join(process.env.BB_TEST_PG_RUN_DIR, 'ca.pem') },
  })
  assert.deepEqual(stdout.trim().split('\n'), ['170012', 't', 't'])
})
