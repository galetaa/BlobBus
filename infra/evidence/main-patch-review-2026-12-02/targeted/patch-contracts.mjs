import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, copyFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { fileURLToPath, URL } from 'node:url'
import test from 'node:test'
import { loadProfile } from '../../../../packages/ops/src/profile.ts'
import { operatorCommandReport } from '../../../../packages/ops/test/operator-command-report.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../../../../', import.meta.url))
const local = ['--profile', 'local-demo']

test('selected main demo port is validated and never overrides explicit configuration', () => {
  for (const port of ['1', '3100', '65535'])
    assert.equal(loadProfile(local, { BB_MAIN_DEMO_PORT: port }).config.gatewayPort, Number(port))
  for (const port of ['', '0', '65536', '03100', '-1', '3000.0', ' 3000', '3000\n', 'x'])
    assert.throws(() => loadProfile(local, { BB_MAIN_DEMO_PORT: port }), /INVALID_DEMO_PORT/)
  const explicit = [...local, '--config', join(root, 'infra/profiles/local-demo.json')]
  assert.equal(loadProfile(explicit, { BB_MAIN_DEMO_PORT: '3100' }).config.gatewayPort, 3000)
  assert.equal(loadProfile(['--profile', 'ci'], { BB_MAIN_DEMO_PORT: '3100' }).config.gatewayPort, 3000)
})

test('Make selects disposable lifecycle only for the main built-in installation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-make-audit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { ...process.env }
  for (const key of ['PROFILE', 'CONFIG', 'BB_CONFIG_FILE', 'BB_INFRA_STATE_DIR', 'BB_MAIN_DEMO_PORT', 'MAKEFLAGS', 'MAKELEVEL']) delete env[key]
  const dry = async (target, variables = [], cwd = root) => (await exec('make', ['-n', target, ...variables], { cwd, env })).stdout
  for (const action of ['start', 'resume', 'stop', 'down'])
    assert.match(await dry(action), new RegExp('coursework-demo\\.mjs ' + action))
  for (const variables of [
    ['CONFIG=/tmp/explicit-profile.json'],
    ['BB_CONFIG_FILE=/tmp/explicit-profile.json'],
    ['BB_INFRA_STATE_DIR=/tmp/independent-blobbus-state'],
    ['PROFILE=local-full', 'CONFIG=/tmp/live-profile.json'],
  ]) {
    assert.doesNotMatch(await dry('start', variables), /coursework-demo/)
    assert.match(await dry('start', variables), /pnpm dev --/)
    assert.doesNotMatch(await dry('down', variables), /--volumes|coursework-demo/)
    assert.match(await dry('down', variables), /infra:down/)
  }
  await copyFile(join(root, 'Makefile'), join(directory, 'Makefile'))
  assert.match(await dry('start', [], directory), /pnpm dev --/)
  assert.doesNotMatch(await dry('down', [], directory), /--volumes|coursework-demo/)
  const introspection = join(directory, 'introspection.mk')
  await writeFile(introspection, "inspect-audit-port:\n\t@printf '%s\\n' '$(MAIN_DEMO)' '$(BB_MAIN_DEMO_PORT)'\n")
  const { stdout } = await exec('make', ['-f', 'Makefile', '-f', introspection, 'inspect-audit-port', 'DEMO_PORT=3100'], { cwd: root, env })
  assert.deepEqual(stdout.trim().split('\n'), ['1', '3100'])
})

test('operator failure JSON survives a genuine Node SQLite warning and rejects ambiguous reports', async () => {
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  delete env.NODE_NO_WARNINGS
  const record = { state: 'FAILED', code: 'REVISION_CONFLICT', operationId: 'audit' }
  let outcome
  try {
    await exec(process.execPath, ['--input-type=module', '-e',
      "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(':memory:'); db.close(); process.stderr.write(JSON.stringify(" + JSON.stringify(record) + ") + '\\n'); process.exitCode = 4;"], { env })
    assert.fail('failure fixture must return code 4')
  } catch (error) {
    assert.equal(error.code, 4)
    outcome = error
  }
  assert.match(outcome.stderr, /ExperimentalWarning: SQLite/)
  assert.deepEqual(operatorCommandReport(outcome), record)
  assert.deepEqual(operatorCommandReport({ stdout: JSON.stringify({ state: 'READY' }), stderr: 'native warning' }), { state: 'READY' })
  assert.throws(() => operatorCommandReport({ stdout: '', stderr: 'warning only\n' }), /EXPECTED_ONE_OPERATOR_FAILURE_REPORT/)
  assert.throws(() => operatorCommandReport({ stdout: '', stderr: JSON.stringify(record) + '\n' + JSON.stringify(record) }), /EXPECTED_ONE_OPERATOR_FAILURE_REPORT/)
})
