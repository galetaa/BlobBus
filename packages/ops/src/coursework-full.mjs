// Configuration belongs to one disposable, private Compose installation.
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath, URL } from 'node:url'
import pg from 'pg'
import { readApplication } from '@blobbus/config/files'
import { admissionPolicy } from '@blobbus/config/admission-policy'
import { formatApiKey, parseApiBearer } from '@blobbus/config/api-key'
import { cloudPool } from '@blobbus/db/cloud'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const { fetch, AbortSignal } = globalThis
const exec = promisify(execFile)
const hash = (data) => createHash('sha256').update(data).digest('hex')
const read = (file) => readFile(file, 'utf8')
const json = async (file) => JSON.parse(await read(file))
async function save(file, value) {
  const temp = file + '.' + randomUUID()
  await writeFile(temp, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  await rename(temp, file)
}
async function exists(file) {
  try {
    await access(file)
    return true
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}
async function run(file, args, env = process.env) {
  try {
    return (await exec(file, args, { cwd: root, env, timeout: 240000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
  } catch {
    throw Error('COURSEWORK_MODULE_COMMAND_FAILED: ' + [file, ...args.slice(0, 2)].join(' '))
  }
}
async function waitFor(label, check, duration = 180000) {
  const end = Date.now() + duration
  do {
    try {
      if (await check()) return
    } catch {
      /* container is starting */
    }
    await delay(1500)
  } while (Date.now() < end)
  throw Error('COURSEWORK_MODULE_TIMEOUT: ' + label)
}
async function initialize(dir) {
  await mkdir(dir, { mode: 0o700, recursive: true })
  if (!(await exists(join(dir, 'genesis.env'))))
    await run(process.execPath, ['contracts/scripts/coursework-genesis.mts', dir])
  const sql = join(dir, 'sql')
  await mkdir(sql, { mode: 0o700, recursive: true })
  for (const role of ['runtime', 'provision', 'migration', 'admin']) {
    if (!(await exists(join(sql, role)))) await save(join(sql, role), randomBytes(32).toString('hex'))
  }
  if (!(await exists(join(sql, 'server.crt')))) {
    await run('openssl', [
      'req',
      '-new',
      '-x509',
      '-nodes',
      '-days',
      '365',
      '-newkey',
      'rsa:3072',
      '-subj',
      '/CN=BlobBus coursework SQL',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      join(sql, 'server.key'),
      '-out',
      join(sql, 'server.crt'),
    ])
  }
  if (!(await exists(join(dir, 'installation.json')))) {
    await save(join(dir, 'installation.json'), {
      installationId: randomUUID(),
      workspaceId: randomUUID(),
      consumerId: randomUUID(),
    })
  }
}

// The private service principal has no known password or interactive grants.
// Each process receives a separate key limited to its actual app/lane or subscription.
async function credentials(state, dir, app, subscriptionId) {
  const db = new pg.Client({ connectionString: await read(join(state.directory, 'credentials/control.url')) })
  await db.connect()
  try {
    await db.query('BEGIN')
    const login = 'course.services'
    const result = await db.query(
      `INSERT INTO control.users(login,normalized_login,display_name,password_hash,password_parameters,role,status)
      VALUES($1,$1,'Сервисы доставки','!', '{}','operator','ACTIVE') ON CONFLICT(normalized_login) DO NOTHING RETURNING id`,
      [login],
    )
    const owner =
      result.rows[0] ??
      (
        await db.query(
          "SELECT id FROM control.users WHERE normalized_login=$1 AND password_hash='!' AND role='operator'",
          [login],
        )
      ).rows[0]
    if (!owner) throw Error('SERVICE_PRINCIPAL_MISMATCH')
    for (const [file, actions] of [
      ['reader.key', ['events:read', 'payload:read', 'config:read']],
      ['intake.key', ['events:publish']],
      ['benchmark.key', ['events:publish', 'events:read']],
      ['consumer.key', ['deliveries:consume', 'payload:read']],
    ]) {
      const path = join(dir, file)
      if (!(await exists(path))) await save(path, formatApiKey(randomUUID(), randomBytes(32)))
      const key = parseApiBearer('Bearer ' + (await read(path)))
      if (!key) throw Error('COURSEWORK_SERVICE_KEY_INVALID: ' + file)
      const { id, digest } = key
      await db.query(
        "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES ($1,$2,$3,$4,'local-demo') ON CONFLICT DO NOTHING",
        [id, digest, owner.id, file],
      )
      const saved = await db.query(
        'SELECT 1 FROM control.api_keys WHERE key_id=$1 AND secret_digest=$2 AND owner_id=$3 AND revoked_at IS NULL',
        [id, digest, owner.id],
      )
      if (!saved.rowCount) throw Error('COURSEWORK_SERVICE_KEY_INACTIVE: ' + file)
      const appId = Buffer.from(app.appId.slice(2), 'hex')
      if (file === 'reader.key')
        await db.query(
          "INSERT INTO control.delivery_grants VALUES ($1,$2,$3,'deliveries:read') ON CONFLICT DO NOTHING",
          [id, appId, subscriptionId],
        )
      if (file === 'consumer.key')
        await db.query(
          'INSERT INTO control.delivery_grants SELECT $1,$2,$3,action FROM unnest($4::text[]) action ON CONFLICT DO NOTHING',
          [id, appId, subscriptionId, actions],
        )
      else {
        const lanes =
          file === 'reader.key'
            ? app.allowedProducerEpochs
            : [app.allowedProducerEpochs[file === 'benchmark.key' ? 1 : 0]]
        for (const lane of lanes)
          await db.query(
            'INSERT INTO control.principal_grants SELECT $1,$2,a,$3,$4,c FROM unnest($5::text[]) a CROSS JOIN unnest($6::smallint[]) c ON CONFLICT DO NOTHING',
            [id, appId, Buffer.from(lane.producer.slice(2), 'hex'), lane.producerEpoch, actions, lane.serviceClasses],
          )
      }
    }
    await db.query('COMMIT')
  } finally {
    await db.end()
  }
}
async function prepareWorkspace(at, ids, origin) {
  const sql = at('sql'),
    cloudHost = new URL(await origin('workspace-db', 5432)).host
  const cloudEnv = {
    CLOUD_ENABLED: 'true',
    CLOUD_INSTALLATION_ID: ids.installationId,
    CLOUD_TLS_CA_FILE: join(sql, 'server.crt'),
    CLOUD_MODERATION_WORKSPACES_FILE: at('moderation.json'),
    BB_COURSEWORK_WORKSPACE: ids.workspaceId,
  }
  await save(at('moderation.json'), [ids.workspaceId])
  for (const [role, variable] of [
    ['runtime', 'CLOUD_DATABASE_URL_FILE'],
    ['provision', 'CLOUD_PROVISION_DATABASE_URL_FILE'],
    ['migration', 'CLOUD_MIGRATION_DATABASE_URL_FILE'],
  ]) {
    const file = at(role + '.url')
    await save(
      file,
      'postgresql://course_' + role + ':' + (await read(join(sql, role))) + '@' + cloudHost + '/workspace',
    )
    cloudEnv[variable] = file
  }
  const db = cloudPool('migration', cloudEnv)
  try {
    await waitFor('PostgreSQL TLS', async () => (await db.query('SELECT 1')).rowCount === 1, 60000)
    await migrateStore(db, 'bb_cloud')
  } finally {
    await db.end()
  }
  delete cloudEnv.CLOUD_MIGRATION_DATABASE_URL_FILE
  for (const role of ['runtime', 'provision']) {
    const pool = cloudPool(role, cloudEnv)
    try {
      await verifyStore(pool, 'bb_cloud')
    } finally {
      await pool.end()
    }
  }
  return cloudEnv
}

async function prepareArchive(at, docker, origin) {
  const archive = at('archive')
  await mkdir(archive, { mode: 0o700, recursive: true })
  for (const role of ['reader', 'writer']) {
    const secret = join(archive, role)
    if (!(await exists(secret))) await save(secret, randomBytes(32).toString('hex'))
    await save(at('archive-' + role + '.json'), { accessKeyId: 'course-' + role, secretAccessKey: await read(secret) })
  }
  await docker([
    'run',
    '--rm',
    '--no-deps',
    '--user',
    String(process.getuid()) + ':' + process.getgid(),
    '-v',
    archive + ':/archive-keys:ro',
    '--entrypoint',
    '/bin/sh',
    'archive-bootstrap',
    '-ec',
    [
      'export MC_CONFIG_DIR=/tmp/mc',
      'export MC_HOST_store="http://bb_archive_admin:$(cat /run/secrets/minio_admin)@minio:9000"',
      'mc admin user add store course-reader "$(cat /archive-keys/reader)"',
      'mc admin policy attach store readonly --user course-reader',
      'mc admin user add store course-writer "$(cat /archive-keys/writer)"',
      'mc admin policy attach store readwrite --user course-writer',
    ].join('\n'),
  ])
  await save(at('archive.json'), {
    endpoint: await origin('minio', 9000),
    bucket: 'blobbus-archive',
    prefix: 'events',
    region: 'us-east-1',
  })
}

async function prepareWorkload(at, config, lane, commandKey, env) {
  if (!(await exists(at('workload.json')))) {
    const { migrateProducer, openProducer, ProducerStore } = await import('../../../apps/demo-producer/dist/index.js')
    const file = at('benchmark.sqlite')
    migrateProducer(file)
    const manifest = readApplication(config.application.manifest, config.application.sha256, config.application.schemas)
    const db = openProducer(file)
    try {
      const store = new ProducerStore(db, manifest, { pendingSignatureLimit: 64, requestedUnitsLimit: 1000000000n })
      const eventId = store.append({
        commandKey,
        producer: lane.producer,
        streamId: lane.streamId,
        producerEpoch: lane.producerEpoch,
        serviceClass: 2,
        eventType: 1,
        payload: {
          jobId: 'benchmark-001',
          executorId: 'benchmark-worker',
          requestedUnits: '10',
          taskDigest: '0x' + hash('coursework benchmark input'),
        },
      })
      await run(
        process.execPath,
        [
          'apps/demo-producer/dist/cli.js',
          'sign-pending',
          '--db',
          file,
          '--manifest',
          config.application.manifest,
          '--sha256',
          config.application.sha256,
          '--schemas',
          config.application.schemas,
          '--pending-limit',
          '64',
          '--key-file',
          at('benchmark'),
        ],
        env,
      )
      await save(at('workload.json'), {
        version: 'network-workload-v1',
        seed: '1',
        durationMs: 10000,
        warmupMs: 0,
        events: [{ offerAtMs: 0, envelope: store.signedEnvelope(eventId) }],
      })
    } finally {
      db.close()
    }
  }
}

export async function prepareFull(state, fresh, env) {
  const dir = join(state.directory, 'modules'),
    at = (name) => join(dir, name)
  if (
    !fresh &&
    !(await exists(at('installation.json'))) &&
    (await exists(join(state.directory, 'apps/producer.sqlite')))
  )
    throw Error('Сохранённые задания относятся к прежнему fixture. Для новой установки выполните make start.')
  await initialize(dir)
  const ids = await json(at('installation.json'))
  const compose = [
    'compose',
    '--env-file',
    '/dev/null',
    '-p',
    state.project,
    '-f',
    resolve(root, process.platform === 'darwin' ? 'infra/compose/compose.macos.yaml' : 'infra/compose/compose.yaml'),
    '-f',
    resolve(root, 'infra/compose/coursework-modules.yaml'),
    '--profile',
    'local-demo',
  ]
  const dockerEnv = { ...env, BB_STORAGE_STATE: state.directory, BB_HOST_GID: String(process.getgid()) }
  const docker = async (args) => {
    try {
      return await run('docker', [...compose, ...args], dockerEnv)
    } catch {
      throw Error(
        'COURSEWORK_COMPOSE_FAILED: ' + args[0] + ' ' + (args[0] === 'run' ? 'archive-bootstrap' : args.at(-1)),
      )
    }
  }
  await docker(['up', '-d', 'validator', 'workspace-db', 'minio'])
  const origin = async (service, port) => {
    const value = await docker(['port', service, String(port)])
    if (!/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value)) throw Error('PRIVATE_MODULE_BIND_REQUIRED')
    return 'http://' + value
  }
  const el = await origin('execution', 8545),
    cl = await origin('beacon', 5052)
  await save(at('el'), el)
  await save(at('cl'), cl)
  const cloudEnv = await prepareWorkspace(at, ids, origin)
  await waitFor('Electra', async () => {
    const head = await (await fetch(cl + '/eth/v2/beacon/blocks/head', { signal: AbortSignal.timeout(3000) })).json()
    return (
      head.version === 'electra' &&
      head.execution_optimistic === false &&
      Number(head.data.message.body.execution_payload.block_number) > 0
    )
  })
  await prepareArchive(at, docker, origin)
  const deploymentFile = at('deployment.json')
  if (!(await exists(deploymentFile))) {
    const block = await (
      await fetch(el, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['0x0', false] }),
      })
    ).json()
    const result = await run(
      process.execPath,
      ['contracts/scripts/deploy.mts', 'contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json'],
      { ...env, BB_DEVNET_DIR: dir, BB_GENESIS_HASH: block.result.hash, M0_EL: el, M0_CL: cl },
    )
    await save(deploymentFile, JSON.parse(result))
  }
  const deployment = await json(deploymentFile),
    deploymentPin = hash(await read(deploymentFile))
  const config = await json(resolve(root, 'infra/profiles/local-demo.json'))
  const application = await json(resolve(root, 'fixtures/gpu-v1/application.json'))
  const producer = await read(at('producer.address'))
  application.chainId = deployment.chainId
  application.registry = deployment.registryAddress.toLowerCase()
  for (const lane of application.allowedProducerEpochs) lane.producer = producer
  application.allowedProducerEpochs.push({
    ...application.allowedProducerEpochs[0],
    producer: await read(at('benchmark.address')),
  })
  await save(at('application.json'), application)
  config.application = {
    manifest: at('application.json'),
    sha256: hash(await read(at('application.json'))),
    schemas: resolve(root, 'packages/config/schemas'),
  }
  const policy = await json(resolve(root, 'fixtures/gpu-v1/admission-policy.json'))
  policy.scheduler = { algorithm: 'blobbus_v1', weights: {} }
  config.admissionPolicy = at('policy.json')
  config.chain = {
    mode: 'local-electra',
    deployment: deploymentFile,
    sha256: deploymentPin,
    executionUrlFile: at('el'),
    beaconUrlFile: at('cl'),
  }
  const fees = at('fees.json')
  await save(fees, {
    maxFeePerGas: '5000000000',
    maxPriorityFeePerGas: '1000000000',
    maxFeePerBlobGas: '1000000000',
    maxGasLimit: '1000000',
    gasMarginBps: '12000',
  })
  config.publisherSender = {
    payer: await read(at('sender.address')),
    payerKeyFile: at('sender'),
    initialNonce: '0',
    totalBudgetWei: '1000000000000000000',
    feesFile: fees,
    feesSha256: hash(await read(fees)),
  }
  config.producerDelivery = { producer, signerKeyFile: at('producer'), intakeCredentialFile: at('intake.key') }
  const migration = join(state.directory, 'credentials/migrator.url')
  const readerEnv = {
    PATH: env.PATH,
    BB_MIGRATION_DB_URL_FILE: migration,
    BB_APP_MANIFEST_FILE: config.application.manifest,
    BB_APP_MANIFEST_SHA256: config.application.sha256,
    BB_SCHEMA_DIR: config.application.schemas,
    BB_DEPLOYMENT_MANIFEST_FILE: deploymentFile,
    BB_DEPLOYMENT_MANIFEST_SHA256: deploymentPin,
    BB_EL_URL_FILE: at('el'),
    BB_CL_URL_FILE: at('cl'),
    BB_RPC_SOURCE_ID: 'local-electra',
  }
  await prepareWorkload(at, config, application.allowedProducerEpochs[1], ids.installationId, env)
  const genesis = await (await fetch(cl + '/eth/v1/beacon/genesis', { signal: AbortSignal.timeout(5000) })).json()
  const manifest = readApplication(config.application.manifest, config.application.sha256, config.application.schemas)
  const limits = { ...JSON.parse(await read(fees)), totalBudgetWei: config.publisherSender.totalBudgetWei }
  delete limits.gasMarginBps
  policy.money = limits
  await save(config.admissionPolicy, policy)
  await save(at('benchmark-environment.json'), {
    id: 'course-electra',
    label: 'Приватная сеть курсовой',
    source: 'LOCAL_EL_CL',
    enabled: true,
    allowSpend: true,
    publisherCredentialFile: at('benchmark.key'),
    readerCredentialFile: at('reader.key'),
    deploymentManifestFile: deploymentFile,
    deploymentManifestSha256: deploymentPin,
    elUrlFile: at('el'),
    clUrlFile: at('cl'),
    rpcSourceId: 'local-electra',
    consensusGenesisValidatorsRoot: genesis.data.genesis_validators_root,
    policyDigest: admissionPolicy(manifest, policy).digest,
    payer: config.publisherSender.payer,
    maxBudgetWei: config.publisherSender.totalBudgetWei,
    releaseCommit: await run('git', ['rev-parse', 'HEAD']),
    dedicatedPayer: true,
    workloads: [
      {
        id: 'course-job',
        label: 'Публикация одного задания',
        file: at('workload.json'),
        sha256: hash(await read(at('workload.json'))),
      },
    ],
  })
  const reader = (action) => run(process.execPath, ['apps/reader/dist/cli.js', action], readerEnv)
  if (!ids.subscriptionId) {
    readerEnv.BB_READER_CONTEXT_ID = JSON.parse(await reader('provision')).contextId
    readerEnv.BB_SUBSCRIPTION_FILE = at('subscription.json')
    await save(readerEnv.BB_SUBSCRIPTION_FILE, {
      appId: application.appId,
      name: 'Задания стенда',
      start: { mode: 'earliest' },
    })
    ids.subscriptionId = JSON.parse(await reader('provision-subscription')).subscriptionId
    await save(at('installation.json'), ids)
  }
  config.consumer = {
    subscriptionId: ids.subscriptionId,
    consumerId: ids.consumerId,
    credentialFile: at('consumer.key'),
    capacity: 64,
  }
  await credentials(state, dir, application, ids.subscriptionId)
  await save(at('profile.json'), config)
  return {
    config,
    env: {
      ...env,
      ...cloudEnv,
      BB_CONFIG_FILE: at('profile.json'),
      BB_READER_API_KEY_FILE: at('reader.key'),
      BB_COURSEWORK_BENCHMARK_FILE: at('benchmark-environment.json'),
      BB_READER_RPC_SOURCE_ID: 'local-electra',
      BB_ARCHIVE_CONFIG_FILE: at('archive.json'),
      BB_ARCHIVE_CREDENTIAL_FILE: at('archive-reader.json'),
      BB_ARCHIVE_WRITER_KEY_FILE: at('archive-writer.json'),
    },
  }
}
