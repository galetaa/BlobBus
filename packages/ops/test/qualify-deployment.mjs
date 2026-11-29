// Verify an existing private deployment. Application qualification is enabled only by the M0 runner.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { promisify } from 'node:util'
import { parseExactJson } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { root as checkout } from '../src/profile.ts'

const exec = promisify(execFile)
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function qualify() {
  const installed = process.env.BB_TEST_INSTALLED_ROOT
  const root = installed || checkout
  const file = resolve(process.env.BB_DEPLOYMENT_MANIFEST_FILE)
  const raw = readBounded(file, 131072)
  assert.equal(digest(raw), process.env.BB_DEPLOYMENT_MANIFEST_SHA256)
  const deployment = parseExactJson(raw, 131072)
  const temp = await mkdtemp(join(tmpdir(), 'bb-electra-preflight-'))
  try {
    const profile = parseExactJson(
      readBounded(join(root, 'infra/profiles/local-demo.json'), 65536),
      65536,
    )
    profile.profile = 'local-full'
    profile.admissionPolicy = join(
      root,
      'fixtures/gpu-v1/admission-policy.json',
    )
    const app = parseExactJson(
      readBounded(join(root, 'fixtures/gpu-v1/application.json'), 1048576),
      1048576,
    )
    app.chainId = deployment.chainId
    // Application manifests use canonical lowercase addresses and exact-byte pins.
    app.registry = deployment.registryAddress.toLowerCase()
    const bytes = JSON.stringify(app, null, 2) + '\n'
    await writeFile(join(temp, 'application.json'), bytes)
    profile.application = {
      manifest: 'application.json',
      sha256: digest(bytes),
      schemas: join(root, 'packages/config/schemas'),
    }
    profile.chain = {
      mode: 'local-electra',
      deployment: file,
      sha256: digest(raw),
      executionUrlFile: resolve(process.env.BB_EL_URL_FILE),
      beaconUrlFile: resolve(process.env.BB_CL_URL_FILE),
    }
    async function probe() {
      const path = join(temp, 'profile.json')
      await writeFile(path, JSON.stringify(profile))
      let output,
        status = 0
      try {
        output = (
          await exec(
            installed ? process.execPath : 'pnpm',
            [
              ...(installed ? [join(root, 'packages/ops/src/validate.ts')] : ['--silent', 'config:validate']),
              '--',
              '--profile',
              'local-full',
              '--config',
              path,
              '--json',
            ],
            { cwd: root, timeout: 60000 },
          )
        ).stdout
      } catch (error) {
        status = error.code
        output = error.stdout
      }
      return { status, ...JSON.parse(output) }
    }
    const accepted = await probe()
    assert.equal(accepted.status, 0)
    assert.equal(accepted.state, 'PASSED')
    if (process.argv[2] === '--release' || installed) {
      const directory = process.env.BB_DEVNET_DIR
      await writeFile(join(directory, 'release-application.json'), bytes, { flag: 'wx' })
      const release = { ...profile, application: { ...profile.application, manifest: 'release-application.json' } }
      await writeFile(join(directory, 'release-profile.json'), JSON.stringify(release, null, 2) + '\n', { flag: 'wx' })
    }
    if (['--applications', '--sender-recovery'].includes(process.argv[2])) {
      const log = await open(
        join(process.env.BB_DEVNET_DIR, 'application.tap'),
        'wx',
        0o600,
      )
      try {
        const suite = spawn(
          process.execPath,
          ['--test', join(checkout, 'packages/ops/test/dev.integration.mjs')],
          {
            cwd: root,
            stdio: ['ignore', log.fd, log.fd],
            env: {
              ...process.env,
              BB_TEST_LOCAL_ELECTRA_PROFILE: join(temp, 'profile.json'),
              BB_TEST_LOCAL_PIPELINE: '1',
              BB_TEST_LOCAL_BROADCAST: '1',
              BB_TEST_LOCAL_CONSUMER:
                process.argv[2] === '--applications' ||
                process.env.BB_TEST_DR_FINALIZED === '1'
                  ? '1'
                  : '0',
              BB_TEST_LOCAL_STALE_BACKUP:
                process.argv[2] === '--sender-recovery' ? '1' : '0',
              BB_TEST_LOCAL_UI: '1',
            },
          },
        )
        const [status] = await once(suite, 'exit')
        assert.equal(
          status,
          0,
          'Private application qualification failed. See application.tap in the run directory.',
        )
      } finally {
        await log.close()
      }
    }
    const forged = JSON.stringify({
      ...deployment,
      runtimeBytecodeHash: '0x' + 'f'.repeat(64),
    })
    assert.notEqual(deployment.runtimeBytecodeHash, '0x' + 'f'.repeat(64))
    await writeFile(join(temp, 'different-code.json'), forged)
    profile.chain.deployment = 'different-code.json'
    profile.chain.sha256 = digest(forged)
    const rejected = await probe()
    assert.equal(rejected.status, 6)
    assert.equal(rejected.code, 'CHAIN_VERIFICATION_FAILED')
    return {
      profile: 'local-full',
      mode: accepted.effective.chainMode,
      chainId: accepted.effective.chainId,
      genesisHash: deployment.genesisHash,
      registry: accepted.effective.registry,
      deploymentTx: deployment.deploymentTx,
      deploymentBlock: deployment.deploymentBlockNumber,
      deploymentBlockHash: deployment.deploymentBlockHash,
      runtimeBytecodeHash: deployment.runtimeBytecodeHash,
      deploymentSha256: digest(raw),
      applicationSha256: accepted.effective.applicationSha256,
      configSha256: accepted.sha256,
      verifiedExit: accepted.status,
      changedRuntimeExit: rejected.status,
      changedRuntimeCode: rejected.code,
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
qualify()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch(() => {
    console.error('DEPLOYMENT_QUALIFICATION_FAILED')
    process.exitCode = 1
  })
