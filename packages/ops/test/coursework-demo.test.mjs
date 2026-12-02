import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { URL, fileURLToPath } from 'node:url'
import { assertFixture, demoEnv, legacyDirectory, projectFor, startSequence, stateBase, tearDown, verifyContainers } from '../src/coursework-demo.mjs'

const fixture = JSON.parse(await readFile(new URL('../../../infra/profiles/local-demo.json', import.meta.url), 'utf8'))
const compose = fileURLToPath(new URL('../../../infra/compose/compose.yaml', import.meta.url))
const labels = (project, service = 'postgres') => ({ 'com.docker.compose.project': project, 'com.docker.compose.service': service, 'com.docker.compose.project.config_files': compose })
const pg = (s) => ({ Config: { Labels: labels(s.project) }, Mounts: [{ Type: 'bind', Source: join(s.directory, 'socket'), Destination: '/var/run/postgresql' }] })
async function installation(t) {
  const home = await mkdtemp(join(tmpdir(), 'bb-demo-life-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, 'local-demo')
  await mkdir(join(directory, 'apps'), { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'apps/producer.sqlite'), 'retained SQLite')
  return { home, directory, project: projectFor(directory) }
}
function dockerFixture(s) {
  let running = true, volumes = true, networks = true
  const calls = []
  const query = async (file, argv) => {
    assert.equal(file, 'docker')
    if (argv[0] === 'ps') return running ? 'container123' : ''
    if (argv[0] === 'inspect') return JSON.stringify([pg(s)])
    if (argv[0] === 'volume') return volumes ? s.project + '_pgdata\n' + s.project + '_objects' : ''
    if (argv[0] === 'network') return networks ? (argv.includes('--format') ? s.project + '_storage' : 'netid') : ''
    throw Error('unexpected Docker query')
  }
  const invoke = async (file, argv, env) => {
    calls.push({ file, argv, env })
    if (file === 'docker') {
      assert.ok(argv.includes(s.project))
      assert.ok(argv.includes('down'))
      assert.equal(env.BB_STORAGE_STATE, s.directory)
      running = false; networks = false
      if (argv.includes('--volumes')) volumes = false
    }
  }
  const launch = async (selected, file, argv, env) => { assert.equal(selected, s); calls.push({ file, argv, env }) }
  return { query, invoke, launch, calls, state: () => ({ running, volumes, networks }) }
}

test('built-in fixture guard rejects live or modified configuration', () => {
  assert.doesNotThrow(() => assertFixture(fixture))
  assert.throws(() => assertFixture({ ...fixture, chain: { mode: 'local-electra' } }), /FIXTURE_REQUIRED/)
  assert.throws(() => assertFixture({ ...fixture, profile: 'local-full' }), /FIXTURE_REQUIRED/)
  assert.throws(() => assertFixture({ ...fixture, gatewayPort: 3001 }), /FIXTURE_REQUIRED/)
})
test('one stable main identity overrides old env; external migration is never selected', () => {
  const directory = join(stateBase('/home/test'), 'local-demo')
  const env = demoEnv(directory, { BB_INFRA_STATE_DIR: '/some/old/base', BB_CONFIG_FILE: '/old/config', BB_MIGRATION_DB_URL_FILE: '/remote', BB_MIGRATION_TLS_CA_FILE: '/cert', BB_TAILSCALE_HTTP: 'true' })
  assert.equal(env.BB_INFRA_STATE_DIR, stateBase('/home/test'))
  assert.equal(env.BB_CONFIG_FILE, undefined)
  assert.equal(env.BB_MIGRATION_DB_URL_FILE, undefined)
  assert.equal(env.BB_MIGRATION_TLS_CA_FILE, undefined)
  assert.equal(env.BB_TAILSCALE_HTTP, 'true')
})
test('stop removes containers/network but preserves exact volumes and SQLite; down removes both', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  await tearDown(s, false, docker)
  assert.deepEqual(docker.state(), { running: false, volumes: true, networks: false })
  assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
  assert.equal(docker.calls[0].argv.includes('--volumes'), false)
  await tearDown(s, true, docker)
  assert.equal(docker.state().volumes, false)
  assert.equal(docker.calls[1].argv.includes('--volumes'), true)
  await assert.rejects(readFile(join(s.directory, 'apps/producer.sqlite')), { code: 'ENOENT' })
  // Repeated down is harmless, without another Compose invocation.
  await tearDown(s, true, docker)
  assert.equal(docker.calls.length, 2)
})
test('failed Docker cleanup never removes SQLite or credentials', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  await assert.rejects(tearDown(s, true, { ...docker, invoke: async () => {} }), /RESOURCES_REMAIN/)
  assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
  await assert.rejects(tearDown(s, true, { ...docker, invoke: async () => { throw Error('docker failure') } }), /docker failure/)
  assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
})
test('foreign services, identity mismatches and symlink state are rejected', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  assert.throws(() => verifyContainers(s.project, [{ Config: { Labels: labels(s.project, 'foreign') } }]), /FOREIGN_COMPOSE_CONTAINER/)
  await assert.rejects(tearDown({ ...s, project: projectFor('/foreign/local-demo') }, true, docker), /IDENTITY_MISMATCH/)
  const victim = join(s.home, 'victim')
  await mkdir(victim, { mode: 0o700 })
  await writeFile(join(victim, 'marker'), 'untouched')
  await rm(s.directory, { recursive: true, force: true })
  await symlink(victim, s.directory)
  await assert.rejects(tearDown(s, true, docker), /UNSAFE_COURSEWORK_DIRECTORY/)
  assert.equal(await readFile(join(victim, 'marker'), 'utf8'), 'untouched')
  assert.equal(docker.calls.length, 0)
})
test('legacy resolution requires exact selected project and matching owned path identity', () => {
  const home = '/home/galetka', directory = home + '/.local/state/blobbus-clean/local-demo'
  const s = { directory, project: projectFor(directory) }
  assert.equal(s.project, 'blobbus-local-demo-d2f1f6326a698235')
  assert.equal(legacyDirectory(s.project, [pg(s)], home), directory)
  for (const candidate of ['blobbus-coursework', 'blobbus-main', 'custom']) {
    const directory = join(home, '.local/state', candidate, 'local-demo')
    const project = projectFor(directory)
    assert.throws(() => legacyDirectory(project, [pg({ directory, project })], home), /LEGACY_DIRECTORY_NOT_VERIFIED/)
  }
  assert.throws(() => legacyDirectory('kurtosis-core', [pg(s)], home), /INVALID_COURSEWORK_PROJECT/)
  assert.throws(() => legacyDirectory(s.project, [pg({ ...s, directory: '/tmp/local-demo' })], home), /LEGACY_DIRECTORY_NOT_VERIFIED/)
  assert.throws(() => legacyDirectory(s.project, [], home), /LEGACY_CHECKOUT_NOT_VERIFIED/)
})
test('failed build or occupied port preserves data; fresh start seeds after up and migration', async (t) => {
  const s = await installation(t), docker = dockerFixture(s), env = demoEnv(s.directory, {})
  await assert.rejects(startSequence(s, true, env, { ...docker, checkPort: async () => { throw Error('busy') } }), /busy/)
  assert.ok(docker.state().volumes)
  await assert.rejects(startSequence(s, true, env, { ...docker, checkPort: async () => {}, invoke: async (file, argv, selected) => { if (file !== 'docker') throw Error('build failed'); await docker.invoke(file, argv, selected) } }), /build failed/)
  assert.ok(docker.state().volumes)
  assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
  let port, ready = false
  await startSequence(s, true, { ...env, BB_MAIN_DEMO_PORT: '3100' }, { ...docker, checkPort: async value => { port = value }, launch: async (...params) => { await docker.launch(...params); ready = true } })
  const calls = docker.calls
  const position = (str) => calls.findIndex((call) => call.argv.includes(str))
  assert.ok(position('--volumes') > position('build'))
  assert.ok(position('packages/ops/src/migrate.ts') > position('up'))
  assert.ok(position('seed-coursework') > position('packages/ops/src/migrate.ts'))
  assert.ok(position('serve') > position('seed-coursework'))
  assert.equal(ready, true)
  assert.equal(port, 3100)
  assert.equal(calls.find((call) => call.argv.includes('seed-coursework')).env.BB_COURSEWORK_SEED, '1')
})
test('resume does not wipe volumes or reseed', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  await startSequence(s, false, demoEnv(s.directory, {}), { ...docker, checkPort: async () => {} })
  assert.ok(docker.state().volumes)
  assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
  assert.equal(docker.calls.some((c) => c.argv.includes('--volumes') || c.argv.includes('seed-coursework')), false)
})

test('private launcher is stopped before its database containers', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  const marker = join(s.directory, 'apps/launcher.json')
  await writeFile(marker, '{}', { mode: 0o600 })
  await assert.rejects(tearDown(s, true, docker), /LAUNCHER_NOT_STOPPED/)
  assert.ok(docker.state().running)
  assert.ok(docker.state().volumes)
  const order = []
  await tearDown(s, false, {
    ...docker,
    invoke: async (file, argv, env) => {
      if (argv.includes('stop')) { order.push('launcher'); await rm(marker) }
      else { order.push('docker'); await docker.invoke(file, argv, env) }
    },
  })
  assert.deepEqual(order, ['launcher', 'docker'])
  assert.ok(docker.state().volumes)
})
test('unlabelled same-name Docker volumes are never deleted or reused', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  const query = async (file, argv) => argv[0] === 'volume' && argv.includes('--filter') ? '' : docker.query(file, argv)
  await assert.rejects(tearDown(s, true, { ...docker, query }), /UNOWNED_COMPOSE_VOLUME/)
  assert.equal(docker.calls.length, 0)
  assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
})

test('unreachable old launcher is recovered and fresh start proceeds to seed and READY', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  const marker = join(s.directory, 'apps/launcher.json')
  await writeFile(marker, '{}', { mode: 0o600 })
  const order = []
  await startSequence(s, true, demoEnv(s.directory, {}), {
    ...docker,
    invoke: async (file, argv, env) => {
      if (argv.includes('stop')) { order.push('stop'); throw Object.assign(Error('LOCAL_LAUNCHER_UNREACHABLE'), { exitCode: 4 }) }
      if (file === 'docker') order.push('docker')
      await docker.invoke(file, argv, env)
    },
    recover: async (selected) => { assert.equal(selected, s); order.push('recover'); await rm(marker) },
    checkPort: async () => { order.push('port') },
    launch: async () => { order.push('ready') },
  })
  assert.deepEqual(order.slice(0, 4), ['stop', 'recover', 'docker', 'port'])
  assert.equal(order.at(-1), 'ready')
  assert.ok(docker.calls.some((c) => c.argv.includes('seed-coursework')))
})

test('unverified recovery or unsafe launcher state cannot trigger destructive cleanup', async (t) => {
  const s = await installation(t), docker = dockerFixture(s)
  const marker = join(s.directory, 'apps/launcher.json')
  await writeFile(marker, '{}', { mode: 0o600 })
  for (const exitCode of [4, 5]) {
    let recovered = false
    await assert.rejects(tearDown(s, true, {
      ...docker,
      invoke: async () => { throw Object.assign(Error('failed stop'), { exitCode }) },
      recover: async () => { recovered = true; throw Error('unverified recovery') },
    }), exitCode === 4 ? /unverified recovery/ : /failed stop/)
    assert.equal(recovered, exitCode === 4)
    assert.equal(docker.calls.length, 0)
    assert.ok(docker.state().volumes)
    assert.equal(await readFile(join(s.directory, 'apps/producer.sqlite'), 'utf8'), 'retained SQLite')
  }
})
