import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { gatewayTransport, isTailscaleIPv4 } from '@blobbus/config/gateway'
import { LocalProcesses } from './local-processes.ts'
import { verifyDashboardAssets } from './web-readiness.ts'
import { controlLocalLauncher, localLauncherControl } from './local-launcher-control.ts'
import { startChainServices } from './local-chain.ts'
import { validateProfile } from './configuration.ts'
import { Failure, root, run, type Loaded } from './profile.ts'
import { storage, verifyRoleFile } from './storage.ts'

const exec = promisify(execFile)
const producer = resolve(root, 'apps/demo-producer/dist/cli.js')
const consumer = resolve(root, 'apps/demo-consumer/dist/cli.js')
const dashboard = resolve(root, 'apps/dashboard/dist/cli.js')
const action = process.argv.splice(2, 1)[0]
const host = '127.0.0.1'
async function serviceKey(directory: string, name: string) {
  const file = join(directory, name)
  try {
    await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const stage = join(directory, '.key-' + randomUUID())
    try {
      await writeFile(stage, randomBytes(32).toString('hex'), {
        mode: 0o600,
        flag: 'wx',
      })
      try {
        await link(stage, file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    } finally {
      await rm(stage, { force: true })
    }
  }
  const info = await lstat(file)
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    info.size !== 64 ||
    !/^[a-f0-9]{64}$/.test(await readFile(file, 'utf8'))
  )
    throw new Failure(5, 'INVALID_SERVICE_KEY_FILE')
  return file
}

async function launch(loaded: Loaded) {
  const { config, directory } = loaded
  if (!['serve', 'bootstrap-owner', 'setup-code', 'status', 'stop'].includes(action ?? ''))
    throw new Failure(2, 'INVALID_LOCAL_ACTION')
  if (!['local-demo', 'local-full'].includes(config.profile))
    throw new Failure(2, 'LOCAL_PROFILE_REQUIRED')
  const state = storage(config.profile)
  const runtime = join(state.directory, 'apps')
  if (action === 'status' || action === 'stop')
    return { status: 0 as const, data: await controlLocalLauncher(runtime, action) }
  const checked = await validateProfile(loaded)
  const control = await verifyRoleFile(state, 'control')
  await mkdir(runtime, { mode: 0o700, recursive: true })
  const info = await lstat(runtime)
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Failure(5, 'UNSAFE_APPLICATION_DIRECTORY')
  const manifest = resolve(directory, config.application.manifest)
  const schemas = resolve(directory, config.application.schemas)
  const common = {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    BB_APP_MANIFEST_FILE: manifest,
    BB_APP_MANIFEST_SHA256: config.application.sha256,
    BB_SCHEMA_DIR: schemas,
    BB_BIND_HOST: host,
    ...(process.env.BB_COURSEWORK_BENCHMARK_FILE && config.producerDelivery ? { BB_JOB_PRODUCER: config.producerDelivery.producer } : {}),
  }
  const gateway = {
    ...common,
    BB_CONTROL_DB_URL_FILE: control,
    BB_SESSION_KEY_FILE: await serviceKey(runtime, 'session.key'),
  }
  if (action === 'setup-code') {
    const { stdout } = await exec(process.execPath, [dashboard, 'setup-status'], { env: gateway, timeout: 30000 })
    const status = z.strictObject({ setupRequired: z.boolean() }).parse(JSON.parse(stdout))
    if (!status.setupRequired) return { status: 0 as const, data: { setupRequired: false, message: 'An administrator already exists. Sign in with the existing account.' } }
    // Deliberately revealed only by this explicit local operator command.
    // Normal startup reports, HTML and public status never contain the key.
    const setupCode = await readFile(await serviceKey(runtime, 'setup.key'), 'utf8')
    return { status: 0 as const, data: { setupRequired: true, setupCode } }
  }
  if (action === 'bootstrap-owner') {
    const profile = process.env.BB_OWNER_PROFILE_FILE,
      password = process.env.BB_OWNER_PASSWORD_FILE
    if (!profile || !password) throw new Failure(2, 'OWNER_FILES_REQUIRED')
    try {
      const { stdout } = await exec(
        process.execPath,
        [dashboard, 'bootstrap-owner'],
        {
          env: {
            ...gateway,
            BB_OWNER_PROFILE_FILE: resolve(profile),
            BB_OWNER_PASSWORD_FILE: resolve(password),
          },
          timeout: 30000,
        },
      )
      const { ownerId } = z
        .strictObject({ ownerId: z.uuid() })
        .parse(JSON.parse(stdout))
      return { status: 0 as const, data: { ownerId } }
    } catch {
      throw new Failure(5, 'BOOTSTRAP_FAILED')
    }
  }
  let dashboardHost = host
  let tailscaleOrigin: string | undefined
  let dnsName: string | undefined
  const httpFlag = process.env.BB_ALLOW_LOCAL_HTTP ?? 'false'
  if (process.env.BB_TAILSCALE_HTTP === 'true') {
    if (config.profile !== 'local-demo' || httpFlag !== 'true')
      throw new Failure(2, 'TAILSCALE_HTTP_REQUIRES_LOCAL_DEMO')
    try {
      const { stdout } = await exec('tailscale', ['ip', '-4'], { timeout: 5000 })
      const ip = stdout.trim()
      if (!isTailscaleIPv4(ip)) throw new Error('INVALID_TAILSCALE_IP')
      dashboardHost = ip
      // Only accept the node's own Tailscale address or verified MagicDNS names.
      let magicDns = false
      try {
        const status = JSON.parse((await exec('tailscale', ['status', '--json'], {
          timeout: 5000, maxBuffer: 8 * 1024 * 1024,
        })).stdout)
        const self = status.Self
        if (typeof self?.DNSName === 'string' && Array.isArray(self.TailscaleIPs) && self.TailscaleIPs.includes(ip)) {
          const name = self.DNSName.toLowerCase().replace(/\.$/, '')
          if (/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.ts\.net$/.test(name)) dnsName = name
        }
        magicDns = status.CurrentTailnet?.MagicDNSEnabled === true
      } catch { /* IP-only access remains available. */ }
      const shortName = dnsName?.split('.')[0]
      const requested = process.env.BB_TAILSCALE_HOST?.trim().toLowerCase().replace(/\.$/, '')
      const address = requested || (magicDns ? shortName : undefined) || ip
      if (![ip, dnsName, shortName].includes(address)) throw new Error('INVALID_TAILSCALE_HOST')
      tailscaleOrigin = 'http://' + address + ':' + config.gatewayPort
      if (process.env.BB_PUBLIC_ORIGIN && process.env.BB_PUBLIC_ORIGIN !== tailscaleOrigin)
        throw new Error('CONFLICTING_PUBLIC_ORIGIN')
    } catch {
      throw new Failure(2, 'TAILSCALE_HTTP_CONFIGURATION_FAILED')
    }
  }
  const origin = tailscaleOrigin ?? process.env.BB_PUBLIC_ORIGIN ??
    'http://' + host + ':' + config.gatewayPort
  const localOrigin = 'http://localhost:' + config.gatewayPort
  const dashboardAddress = 'http://' + dashboardHost + ':' + config.gatewayPort
  try {
    gatewayTransport(config.profile, origin, dashboardHost, httpFlag, tailscaleOrigin)
  } catch {
    throw new Failure(2, 'HTTPS_OR_EXPLICIT_LOOPBACK_HTTP_REQUIRED')
  }
  const optional: NodeJS.ProcessEnv = {}
  for (const key of [
    'BB_READER_ORIGIN',
    'BB_READER_API_KEY_FILE',
    'BB_READER_RPC_SOURCE_ID',
    'BB_BENCHMARK_NETWORK_CONFIG_FILE',
    'CLOUD_ENABLED',
    'CLOUD_INSTALLATION_ID',
    'CLOUD_MODERATION_WORKSPACES_FILE',
    'BB_COURSEWORK_WORKSPACE',
    'CLOUD_DATABASE_URL_FILE',
    'CLOUD_PROVISION_DATABASE_URL_FILE',
    'CLOUD_TLS_CA_FILE',
  ]) {
    const value = process.env[key]
    if (value !== undefined)
      optional[key] = key.endsWith('_FILE') ? resolve(value) : value
  }
  if (
    (optional.BB_READER_ORIGIN && !optional.BB_READER_API_KEY_FILE) ||
    (config.chain.mode === 'fixture' &&
      optional.BB_READER_API_KEY_FILE &&
      !optional.BB_READER_ORIGIN)
  )
    throw new Failure(2, 'READER_ORIGIN_AND_KEY_REQUIRED')
  const jobs = await verifyRoleFile(state, 'job_auth')
  const serviceFile = await serviceKey(runtime, 'job-service.key')
  const producerEnv = {
    ...common,
    BB_JOB_AUTH_DB_URL_FILE: jobs,
    BB_PORT: '0',
    BB_JOB_SERVICE_SCOPES: 'jobs:read,jobs:write,jobs:publish',
    BB_JOB_SERVICE_KEY_FILE: serviceFile,
    BB_DRAFT_CURSOR_KEY_FILE: await serviceKey(runtime, 'draft-cursor.key'),
  }
  const policyKey =
    config.chain.mode === 'fixture'
      ? undefined
      : await serviceKey(runtime, 'policy-service.key')
  const readerControlKey = policyKey
    ? await serviceKey(runtime, 'reader-control.key')
    : undefined
  const receiptKey = await serviceKey(runtime, 'control-digest.key')
  const db = join(runtime, 'producer.sqlite')
  await exec(process.execPath, [producer, 'migrate', '--db', db], {
    env: common,
    timeout: 30000,
  })
  const services = new LocalProcesses()
  let ready = false
  let launcher: Awaited<ReturnType<typeof localLauncherControl>> | undefined
  try {
    launcher = await localLauncherControl(runtime, services.stop, () => ({ ready, origin, ...(tailscaleOrigin && { localOrigin }), services: services.names }))
    const chain = await startChainServices(
      loaded,
      state,
      common,
      services,
      checked.firstScanBlock,
      policyKey,
      readerControlKey,
    )
    if (chain && optional.BB_READER_API_KEY_FILE && !optional.BB_READER_ORIGIN)
      optional.BB_READER_ORIGIN = chain.readerOrigin
    const producerArgs = [
      '--db',
      db,
      '--manifest',
      manifest,
      '--sha256',
      config.application.sha256,
      '--schemas',
      schemas,
      '--pending-limit',
      '64',
    ]
    const jobOrigin = await services.http(
      'demo-producer',
      producer,
      ['serve', ...producerArgs],
      producerEnv,
    )
    if (config.producerDelivery && chain) {
      await services.worker(
        'outbox-dispatch',
        producer,
        [
          'dispatch-worker',
          ...producerArgs,
          '--publisher',
          chain.publisherOrigin,
          '--credential-file',
          resolve(directory, config.producerDelivery.intakeCredentialFile),
        ],
        common,
      )
      await services.worker(
        'event-signer',
        producer,
        [
          'sign-worker',
          ...producerArgs,
          '--key-file',
          resolve(directory, config.producerDelivery.signerKeyFile),
        ],
        { ...common, BB_EXPECTED_PRODUCER: config.producerDelivery.producer },
      )
    }
    if (config.consumer && chain) {
      const consumerDb = join(runtime, 'consumer.sqlite')
      await exec(process.execPath, [consumer, 'migrate'], {
        env: { PATH: process.env.PATH, BB_CONSUMER_SQLITE: consumerDb },
        timeout: 30000,
      })
      const key = await serviceKey(runtime, 'consumer-receipt.key')
      const receiptOrigin = await services.worker('demo-consumer', consumer, ['worker'], {
        ...common,
        BB_CONSUMER_SQLITE: consumerDb,
        BB_READER_ORIGIN: chain.readerOrigin,
        BB_SUBSCRIPTION_ID: config.consumer.subscriptionId,
        BB_CONSUMER_ID: config.consumer.consumerId,
        BB_CONSUMER_RECEIPT_KEY_FILE: key,
        BB_CONSUMER_CAPACITY: String(config.consumer.capacity),
        BB_CONSUMER_API_KEY_FILE: resolve(
          directory,
          config.consumer.credentialFile,
        ),
      })
      if (receiptOrigin) {
        optional.BB_CONSUMER_RECEIPT_ORIGIN = receiptOrigin
        optional.BB_CONSUMER_RECEIPT_KEY_FILE = key
      }
    }
    if (chain && policyKey && process.env.BB_COURSEWORK_BENCHMARK_FILE) {
      const environment = JSON.parse(await readFile(process.env.BB_COURSEWORK_BENCHMARK_FILE, 'utf8'))
      const path = join(runtime, 'benchmark-network.json')
      await writeFile(path, JSON.stringify({ version: 1, environments: [{
        ...environment, publisherOrigin: chain.publisherOrigin, readerOrigin: chain.readerOrigin, publisherControlCredentialFile: policyKey,
      }] }), { mode: 0o600 })
      optional.BB_BENCHMARK_NETWORK_CONFIG_FILE = path
    }
    await services.http('dashboard', dashboard, ['serve-ui'], {
      ...gateway,
      ...optional,
      BB_PROFILE: config.profile,
      BB_BIND_HOST: dashboardHost,
      ...(tailscaleOrigin ? { BB_TAILSCALE_ORIGIN: tailscaleOrigin } : {}),
      ...(dnsName ? { BB_TAILSCALE_DNS_NAME: dnsName } : {}),
      BB_PORT: String(config.gatewayPort),
      BB_PUBLIC_ORIGIN: origin,
      BB_ALLOW_LOCAL_HTTP: httpFlag,
      BB_DEPLOYMENT_NAME:
        process.env.BB_DEPLOYMENT_NAME ?? 'BlobBus',
      BB_SETUP_KEY_FILE: await serviceKey(runtime, 'setup.key'),
      BB_BENCHMARK_RUN_DIR: join(runtime, 'benchmark-runs'),
      ...(chain && policyKey
        ? {
            BB_POLICY_ORIGIN: chain.publisherOrigin,
            BB_POLICY_SERVICE_KEY_FILE: policyKey,
          }
        : {}),
      ...(chain &&
      optional.BB_READER_ORIGIN === chain.readerOrigin &&
      readerControlKey
        ? { BB_READER_CONTROL_KEY_FILE: readerControlKey }
        : {}),
      BB_JOB_ORIGIN: jobOrigin,
      BB_JOB_SERVICE_KEY_FILE: serviceFile,
      BB_CONTROL_DIGEST_KEY_FILE: receiptKey,
    })
    const health = await services.wait(
      fetch(dashboardAddress + '/health/ready', {
        redirect: 'error',
        signal: AbortSignal.timeout(6500),
      }),
    )
    const report = await health.json()
    if (
      health.status !== 200 ||
      !z
        .object({ role: z.literal('dashboard'), state: z.literal('READY') })
        .safeParse(report).success
    )
      throw new Failure(4, 'DASHBOARD_UNREADY')
    await services.wait(
      verifyDashboardAssets(dashboardAddress),
    )
    if (tailscaleOrigin) await services.wait(verifyDashboardAssets(localOrigin))
    ready = true
    process.stdout.write(
      JSON.stringify({
        state: 'READY',
        operationId: 'dev',
        profile: config.profile,
        origin,
        ...(tailscaleOrigin && { localOrigin }),
        chainMode: config.chain.mode,
        services: services.names,
        ...chain,
        configSha256: checked.data.sha256,
      }) + '\n',
    )
    await services.untilStopped()
  } catch (error) {
    if (!(error instanceof Failure && error.message === 'STOP_REQUESTED'))
      throw error
  } finally {
    try { await services.close() }
    finally { await launcher?.close() }
  }
  return { status: 0 as const, data: { stopped: true } }
}
await run(action === 'bootstrap-owner' ? 'owner:bootstrap' : action === 'serve' ? 'dev' : 'dev:' + action, launch)
