import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  readdir,
  cp,
  rename,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import {
  createConfigSnapshot,
  verifyConfigSnapshot,
} from '../src/config-snapshot.ts'
test('Portable configuration verifies exact schema bytes after source loss and leaves external credentials to provisioning', async (t) => {
  const root = fileURLToPath(new URL('../../../', import.meta.url)),
    dir = await mkdtemp(join(tmpdir(), 'bb-conf-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'source')
  await mkdir(source)
  const config = JSON.parse(
    await readFile(join(root, 'infra/profiles/local-demo.json')),
  )
  config.application.manifest = 'app.json'
  config.application.schemas = 'schemas'
  config.admissionPolicy = 'policy.json'
  const input = join(source, 'original-config.json'),
    originalApp = resolve(root, 'fixtures/gpu-v1/application.json'),
    policy = resolve(root, 'fixtures/gpu-v1/admission-policy.json')
  await cp(originalApp, join(source, 'app.json'))
  await cp(join(root, 'packages/config/schemas'), join(source, 'schemas'), {
    recursive: true,
  })
  await cp(policy, join(source, 'policy.json'))
  const secret = 'SYNTHETIC-DO-NOT-EXPORT'
  await writeFile(join(source, 'operator.key'), secret)
  const hash = '0x' + 'ab'.repeat(32)
  const app = JSON.parse(await readFile(originalApp))
  const deployment = {
    chainId: app.chainId,
    registryAddress: app.registry,
    genesisHash: hash,
    firstScanBlock: '7',
    deploymentBlockNumber: '7',
    deploymentBlockHash: hash,
    runtimeBytecodeHash: hash,
    activeFork: 'electra',
    wrapper: 'EIP-4844 v0',
  }
  const raw = JSON.stringify(deployment)
  config.chain = {
    mode: 'local-electra',
    deployment: 'release.json',
    sha256: createHash('sha256').update(raw).digest('hex'),
    executionUrlFile: 'operator.key',
    beaconUrlFile: 'operator.key',
  }
  await writeFile(join(source, 'release.json'), raw)
  await writeFile(input, JSON.stringify(config))
  const result = await createConfigSnapshot(input, dir)
  assert.equal(
    await readFile(join(result.path, 'original.json'), 'utf8'),
    JSON.stringify(config),
  )
  assert.deepEqual(
    await readFile(join(source, 'release.json')),
    await readFile(join(result.path, 'deployment.json')),
  )
  await rename(source, join(dir, 'source-unavailable'))
  assert.equal(
    verifyConfigSnapshot(result.path, result.sha256).applicationSha256,
    config.application.sha256,
  )
  const restored = JSON.parse(await readFile(join(result.path, 'profile.json')))
  assert.equal(restored.chain.executionUrlFile, 'secrets/el.url')
  assert.equal((await readdir(result.path)).includes('secrets'), false)
  for (const file of [
    'original.json',
    'profile.json',
    'deployment.json',
    'application.json',
    'manifest.json',
    'admission.json',
  ])
    assert.equal(
      (await readFile(join(result.path, file), 'utf8')).includes(secret),
      false,
    )
  const file = join(result.path, 'schemas', 'JobCreated.v1.json')
  const exact = await readFile(file, 'utf8')
  await writeFile(file, exact + '\n')
  assert.throws(
    () => verifyConfigSnapshot(result.path, result.sha256),
    /CONFIG_SNAPSHOT_MEMBER_MISMATCH/,
  )
  assert.throws(
    () => verifyConfigSnapshot(result.path, '0'.repeat(64)),
    /BACKUP_MANIFEST_MISMATCH/,
  )
})
