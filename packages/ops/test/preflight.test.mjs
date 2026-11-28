import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as httpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import process from 'node:process'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import { jsonSchema, loadProfile, root } from '../src/profile.ts'

const fixtures = resolve(root, 'fixtures/gpu-v1')
const base = JSON.parse(
  await readFile(resolve(root, 'infra/profiles/local-demo.json')),
)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bb-preflight-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = globalThis.structuredClone(base)
  config.application.manifest = join(fixtures, 'application.json')
  config.application.schemas = resolve(root, 'packages/config/schemas')
  config.admissionPolicy = join(fixtures, 'admission-policy.json')
  const file = join(directory, 'profile.json')
  const save = () => writeFile(file, JSON.stringify(config))
  await save()
  return { config, directory, file, save }
}
function cli(script, profile, file) {
  return new Promise((accept, reject) => {
    const child = spawn(
      process.execPath,
      [
        resolve(root, 'packages/ops/src', script + '.ts'),
        '--',
        '--profile',
        profile,
        '--config',
        file,
        '--json',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = '',
      stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (status) => {
      try {
        accept({ status, report: JSON.parse(stdout), text: stdout + stderr })
      } catch (error) {
        reject(error)
      }
    })
  })
}
async function listen(t, server) {
  await new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', accept)
  })
  t.after(() => new Promise((accept) => server.close(accept)))
  return server.address().port
}
test('published JSON schema follows the parser and resolves a profile selected through the environment', async () => {
  assert.deepEqual(
    JSON.parse(
      await readFile(resolve(root, 'infra/profiles/profile.schema.json')),
    ),
    jsonSchema(),
  )
  assert.equal(loadProfile([], { BB_ENV: 'ci' }).config.chain.mode, 'fixture')
  assert.throws(() => loadProfile([], {}))
  assert.throws(
    () => loadProfile(['--profile', 'ci', '--profile', 'local-demo'], {}),
    /DUPLICATE_OPTION/,
  )
  assert.throws(
    () => loadProfile(['--profile', 'testnet'], {}),
    /EXPLICIT_CONFIG_REQUIRED/,
  )
})
test('profile, duplicate fields, unknown fields and incompatible live modes fail before opening a source', async (t) => {
  const { config, file, save } = await workspace(t)
  function load(profile = config.profile) {
    return loadProfile(['--profile', profile, '--config', file], {})
  }
  assert.throws(() => load('ci'), /PROFILE_MISMATCH/)
  config.producerDelivery = {
    producer: '0x' + '1'.repeat(40),
    signerKeyFile: 'sign.key',
    intakeCredentialFile: 'intake.key',
  }
  await save()
  assert.throws(() => load(), /PRODUCER_DELIVERY_REQUIRES_PRIVATE_CHAIN/)
  delete config.producerDelivery
  config.publisherSender = {
    payer: '0x' + '2'.repeat(40),
    payerKeyFile: 'payer',
    initialNonce: '0',
    totalBudgetWei: '1',
    feesFile: 'fees',
    feesSha256: '0'.repeat(64),
  }
  await save()
  assert.throws(() => load(), /SENDER_REQUIRES_PRIVATE_CHAIN/)
  delete config.publisherSender
  config.consumer = {
    subscriptionId: 'bffc8bd7-bb55-4714-8dfb-ad39860f5295',
    consumerId: 'bffc8bd7-bb55-4714-8dfb-ad39860f5296',
    credentialFile: 'key',
    capacity: 1,
  }
  await save()
  assert.throws(() => load(), /CONSUMER_REQUIRES_PRIVATE_READER/)
  delete config.consumer
  for (const profile of ['course-demo', 'prod-like', 'testnet', 'local-full']) {
    config.profile = profile
    await save()
    assert.throws(() => load(), /CHAIN_PROFILE_MISMATCH/)
  }
  config.profile = 'ci'
  config.chain = {
    mode: 'local-electra',
    deployment: 'missing',
    sha256: 'a'.repeat(64),
    executionUrlFile: 'missing',
    beaconUrlFile: 'missing',
  }
  await save()
  assert.throws(() => load(), /CHAIN_PROFILE_MISMATCH/)
  await writeFile(file, '{"profile":"ci","profile":"local-demo"}')
  assert.throws(() => load(), /INVALID_ARGUMENTS_OR_CONFIG/)
  config.password = 'NEVER_ECHO_THIS'
  await save()
  const rejected = await cli('doctor', 'ci', file)
  assert.equal(rejected.status, 2)
  assert.ok(!rejected.text.includes(config.password))
})
test('effective configuration is deterministic, validates exact bytes and enforces the B7 deadline floor', async (t) => {
  const { config, directory, file, save } = await workspace(t)
  const valid = await cli('validate', 'local-demo', file)
  assert.equal(valid.status, 0)
  assert.equal(
    valid.report.sha256,
    sha256(JSON.stringify(valid.report.effective)),
  )
  assert.ok(!valid.text.includes(directory))
  config.admissionPolicy = join(directory, 'policy.json')
  const policy = JSON.parse(
    await readFile(join(fixtures, 'admission-policy.json')),
  )
  await writeFile(config.admissionPolicy, JSON.stringify(policy))
  await save()
  assert.equal(
    (await cli('validate', 'local-demo', file)).report.sha256,
    valid.report.sha256,
  )
  policy.urgentMs = 3000
  await writeFile(config.admissionPolicy, JSON.stringify(policy))
  assert.equal(
    (await cli('validate', 'local-demo', file)).report.code,
    'ADMISSION_POLICY_INVALID',
  )
  config.application.sha256 = '0'.repeat(64)
  await save()
  assert.equal((await cli('validate', 'local-demo', file)).status, 6)
})
test('doctor diagnoses a busy port and a configured storage minimum independently', async (t) => {
  const { config, file, save } = await workspace(t)
  config.gatewayPort = await listen(t, createServer())
  config.minimumFreeMiB = Number.MAX_SAFE_INTEGER
  await save()
  const result = await cli('doctor', 'local-demo', file)
  for (const [name, code] of [
    ['freeBytes', 'INSUFFICIENT_FREE_SPACE'],
    ['gatewayPort', 'GATEWAY_PORT_UNAVAILABLE'],
  ]) {
    assert.deepEqual(
      result.report.checks.find((c) => c.name === name),
      { name, status: 5, code },
    )
  }
  assert.notEqual(result.status, 0)
})
test('live preflight checks both sources, rejects changed registry code and redacts endpoint secrets', async (t) => {
  const { config, directory, file, save } = await workspace(t)
  const elFile = join(directory, 'el'),
    clFile = join(directory, 'cl')
  const genesis = '0x' + 'a'.repeat(64),
    head = '0x' + 'b'.repeat(64)
  const fingerprint =
    '0x07ad118d6cc8642c86c03827f276d8b791a65e5c99a3845faf186be720a1455d'
  let suppliedCode = '0x6000'
  const port = await listen(
    t,
    httpServer(async (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET') {
        res.end(
          JSON.stringify({
            version: 'electra',
            execution_optimistic: false,
            data: {
              message: {
                body: {
                  execution_payload: { block_hash: head, block_number: '2' },
                },
              },
            },
          }),
        )
        return
      }
      let body = ''
      for await (const chunk of req) body += chunk
      const { id, method, params } = JSON.parse(body)
      const results = {
        eth_chainId: '0x7a69',
        eth_getCode: suppliedCode,
        eth_getBlockByNumber: { hash: params[0] === '0x0' ? genesis : head },
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }))
    }),
  )
  const secret = 'NEVER_ECHO_THIS'
  await writeFile(elFile, 'http://127.0.0.1:' + port + '/' + secret)
  await writeFile(clFile, 'http://127.0.0.1:' + port + '/' + secret)
  const deployment = JSON.stringify({
    chainId: '31337',
    genesisHash: genesis,
    registryAddress: '0x' + '1'.repeat(40),
    firstScanBlock: '2',
    deploymentBlockNumber: '2',
    deploymentBlockHash: head,
    runtimeBytecodeHash: fingerprint,
    activeFork: 'electra',
    wrapper: 'EIP-4844 v0',
  })
  await writeFile(join(directory, 'deployment.json'), deployment)
  config.profile = 'local-full'
  config.chain = {
    mode: 'local-electra',
    deployment: 'deployment.json',
    sha256: sha256(deployment),
    executionUrlFile: 'el',
    beaconUrlFile: 'cl',
  }
  await save()
  const live = await cli('validate', config.profile, file)
  assert.equal(live.status, 0, live.text)
  assert.equal(live.report.effective.deploymentSha256, sha256(deployment))
  suppliedCode = '0x60ff'
  const mismatch = await cli('validate', config.profile, file)
  assert.equal(mismatch.status, 6)
  assert.ok(!mismatch.text.includes(secret))
  await writeFile(clFile, 'http://127.0.0.1:0/' + secret)
  const unavailable = await cli('validate', config.profile, file)
  assert.equal(unavailable.status, 4)
  assert.equal(unavailable.report.retryable, true)
  assert.ok(!unavailable.text.includes(secret))
})

test('the payer reads the exact pinned fee file and rejects unrepresentable policy values', async (t) => {
  const { directory } = await workspace(t)
  const file = join(directory, 'fees.json')
  const fees = {
    maxFeePerGas: '2',
    maxPriorityFeePerGas: '1',
    maxFeePerBlobGas: '3',
    maxGasLimit: '1000000',
    gasMarginBps: '12000',
  }
  const bytes = JSON.stringify(fees)
  await writeFile(file, bytes)
  assert.equal(readDispatchFees(file, sha256(bytes)).maxFeePerGas, 2n)
  await writeFile(file, bytes + '\n')
  assert.throws(
    () => readDispatchFees(file, sha256(bytes)),
    /DISPATCH_FEE_PIN_MISMATCH/,
  )
  for (const changes of [
    { maxPriorityFeePerGas: '3' },
    { gasMarginBps: '9999' },
    { maxGasLimit: (2n ** 256n).toString() },
  ]) {
    const invalid = JSON.stringify({ ...fees, ...changes })
    await writeFile(file, invalid)
    assert.throws(() => readDispatchFees(file, sha256(invalid)))
  }
})
