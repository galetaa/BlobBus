import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareStorage, storage, storageComposeFile, verifyRoleFile } from '../src/storage.ts'

const roles = ['migrator', 'publisher', 'reader', 'control', 'intake_auth', 'job_auth']
async function withState(t) {
  const previous = process.env.BB_INFRA_STATE_DIR
  // Keep the legacy Unix path below the kernel's pathname limit.
  const directory = await mkdtemp(join(tmpdir(), 'bb-pg-'))
  process.env.BB_INFRA_STATE_DIR = directory
  t.after(async () => {
    if (previous === undefined) delete process.env.BB_INFRA_STATE_DIR
    else process.env.BB_INFRA_STATE_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })
}
async function secrets(state) {
  const names = ['db_admin', 'minio_admin', ...roles.map((role) => 'roles/' + role)]
  return Promise.all(names.map((name) => readFile(join(state.credentials, name), 'utf8')))
}

test('macOS local-demo selects loopback without changing project identity or Linux profiles', async (t) => {
  await withState(t)
  const mac = storage('local-demo', 'darwin')
  const linux = storage('local-demo', 'linux')
  assert.equal(mac.transport, 'macos-loopback')
  assert.equal(storageComposeFile(mac), 'infra/compose/compose.macos.yaml')
  assert.equal(storageComposeFile(linux), 'infra/compose/compose.yaml')
  assert.equal(storageComposeFile(storage('course-demo', 'darwin')), 'infra/compose/compose.yaml')
  assert.equal(linux.transport, 'unix')
  assert.equal(mac.project, linux.project)
  assert.equal(mac.directory, linux.directory)
  assert.equal(storage('ci', 'darwin').transport, 'unix')
  assert.equal(storage('local-full', 'darwin').transport, 'unix')
  assert.equal(storage('course-demo', 'darwin').transport, 'unix')
  await prepareStorage(mac)
  assert.ok(!(await readdir(mac.directory)).includes('socket'))
  for (const role of roles) {
    const file = await verifyRoleFile(mac, role)
    const url = new URL(await readFile(file, 'utf8'))
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.port, '15432')
    assert.equal(url.pathname, '/blobbus')
    assert.equal(url.username, 'bb_install_' + role)
    assert.equal(url.password, await readFile(join(mac.credentials, 'roles', role), 'utf8'))
    assert.equal(url.search, '')
    assert.equal((await lstat(file)).mode & 0o777, 0o600)
  }
})

test('legacy macOS installation converts DSNs, preserving every generated secret; retry is idempotent', async (t) => {
  await withState(t)
  const legacy = storage('local-demo', 'linux')
  const mac = storage('local-demo', 'darwin')
  await prepareStorage(legacy)
  const before = await secrets(legacy)
  for (const role of roles) {
    const file = await verifyRoleFile(legacy, role)
    const url = new URL(await readFile(file, 'utf8'))
    assert.equal(url.hostname, 'localhost')
    assert.equal(url.searchParams.get('host'), legacy.socket)
  }
  await prepareStorage(mac)
  assert.deepEqual(await secrets(mac), before)
  const converted = await Promise.all(roles.map(async (role) => readFile(await verifyRoleFile(mac, role), 'utf8')))
  await prepareStorage(mac)
  assert.deepEqual(await secrets(mac), before)
  assert.deepEqual(await Promise.all(roles.map(async (role) => readFile(await verifyRoleFile(mac, role), 'utf8'))), converted)
  await assert.rejects(verifyRoleFile(legacy, 'migrator'), /INVALID_STORAGE_CREDENTIAL/)
})

test('legacy conversion rejects foreign DSNs before rewriting any generated URL', async (t) => {
  await withState(t)
  const legacy = storage('local-demo', 'linux')
  const mac = storage('local-demo', 'darwin')
  await prepareStorage(legacy)
  const first = await verifyRoleFile(legacy, 'migrator')
  const before = await readFile(first, 'utf8')
  await writeFile(join(legacy.credentials, 'job_auth.url'), 'postgresql://untrusted.invalid/blobbus')
  await assert.rejects(prepareStorage(mac), /INVALID_STORAGE_CREDENTIAL/)
  assert.equal(await readFile(first, 'utf8'), before)
})

test('a partially converted legacy set can safely resume without rotating secrets', async (t) => {
  await withState(t)
  const legacy = storage('local-demo', 'linux')
  const mac = storage('local-demo', 'darwin')
  await prepareStorage(legacy)
  const before = await secrets(legacy)
  const file = await verifyRoleFile(legacy, 'control')
  const url = new URL(await readFile(file, 'utf8'))
  url.hostname = '127.0.0.1'
  url.port = '15432'
  url.search = ''
  await writeFile(file, url.href)
  await prepareStorage(mac)
  for (const role of roles) await verifyRoleFile(mac, role)
  assert.deepEqual(await secrets(mac), before)
})
import process from 'node:process'
import { URL } from 'node:url'
