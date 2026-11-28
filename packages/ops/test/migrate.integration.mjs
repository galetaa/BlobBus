import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import test from 'node:test'

const exec = promisify(execFile)
test('root migration command checks the owner and reconciles per-schema commits after a failed run', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-migrate-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'private-url')
  const root = resolve(import.meta.dirname, '../../..')
  const credential = 'REDACT_MIGRATION_TEST'
  const writeUser = (user) =>
    writeFile(
      file,
      'postgresql://' +
        user +
        ':' +
        credential +
        '@localhost:' +
        process.env.PGPORT +
        '/postgres?host=' +
        encodeURIComponent(process.env.PGHOST),
      { mode: 0o600 },
    )
  async function run(environment = { BB_MIGRATION_DB_URL_FILE: file }) {
    let code = 0,
      body,
      diagnostic
    try {
      const result = await exec(
        'pnpm',
        ['--silent', 'db:migrate', '--', '--profile', 'ci', '--json'],
        {
          cwd: root,
          env: { ...process.env, ...environment },
          timeout: 30000,
        },
      )
      body = result.stdout
      diagnostic = result.stderr
    } catch (error) {
      code = error.code
      body = error.stdout
      diagnostic = error.stderr
    }
    assert.ok(!(body + diagnostic).includes(credential))
    return { exit: code, ...JSON.parse(body) }
  }
  assert.equal(
    (await run({ BB_MIGRATION_DB_URL_FILE: '' })).code,
    'MIGRATION_CREDENTIAL_REQUIRED',
  )
  await writeUser('bb_test_reader')
  const denied = await run()
  assert.equal(denied.exit, 3)
  assert.equal(denied.state, 'FAILED')
  assert.equal(denied.code, 'MIGRATION_OWNER_REQUIRED')
  assert.deepEqual(denied.stores, [])
  await writeUser('bb_test_admin')
  assert.equal((await run()).code, 'MIGRATION_OWNER_REQUIRED')
  await writeUser('bb_test_migrator')
  const first = await run()
  assert.equal(first.state, 'PASSED')
  assert.deepEqual(
    first.stores.map((s) => s.store),
    ['control', 'publisher', 'reader'],
  )
  for (const store of first.stores) {
    assert.equal(store.previousVersion, 0)
    assert.equal(store.applied, store.version)
    assert.ok(store.version > 0)
  }
  const second = await run()
  assert.deepEqual(
    second.stores,
    first.stores.map((s) => ({ ...s, previousVersion: s.version, applied: 0 })),
  )
  const sql = async (statement) =>
    (
      await exec('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement])
    ).stdout.trim()
  const digest = await sql(
    'SELECT digest FROM publisher.schema_migrations WHERE version=1',
  )
  assert.match(digest, /^[a-f0-9]{64}$/)
  await sql(
    "UPDATE publisher.schema_migrations SET digest='changed' WHERE version=1",
  )
  const mismatch = await run()
  assert.equal(mismatch.exit, 6)
  assert.equal(mismatch.code, 'MIGRATION_INCOMPATIBLE')
  assert.equal(mismatch.stage, 'publisher')
  assert.deepEqual(mismatch.stores, [second.stores[0]])
  await sql(
    "UPDATE publisher.schema_migrations SET digest='" +
      digest +
      "' WHERE version=1",
  )
  assert.deepEqual((await run()).stores, second.stores)
  const secureEnv = {
    BB_MIGRATION_DB_URL_FILE: file,
    BB_MIGRATION_TLS_CA_FILE: join(process.env.PGHOST, 'ca.pem'),
  }
  // psql reads the test-only password on stdin, never in the process arguments.
  const { spawn } = await import('node:child_process')
  const passwordProcess = spawn('psql', ['-Xq', '-v', 'ON_ERROR_STOP=1'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  const completed = new Promise((accept, reject) => {
    passwordProcess.once('error', reject)
    passwordProcess.once('close', accept)
  })
  passwordProcess.stdin.end(
    "ALTER ROLE bb_test_migrator PASSWORD '" + credential + "';",
  )
  assert.equal(await completed, 0)
  const tcp =
    'postgresql://bb_test_migrator:' +
    credential +
    '@localhost:' +
    process.env.PGPORT +
    '/postgres'
  await writeFile(file, tcp)
  assert.equal((await run(secureEnv)).exit, 0)
  await writeFile(file, tcp.replace('@localhost:', '@127.0.0.1:'))
  assert.notEqual((await run(secureEnv)).exit, 0)
  await writeFile(
    file,
    'postgres://bb_test_migrator:' +
      credential +
      '@localhost/postgres?sslmode=disable',
  )
  assert.equal((await run()).code, 'INVALID_MIGRATION_CONFIGURATION')
})
