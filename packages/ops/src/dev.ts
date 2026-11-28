import { execFile, fork, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { gatewayTransport } from '@blobbus/config/gateway'
import { validateProfile } from './configuration.ts'
import { Failure, root, run, type Loaded } from './profile.ts'
import { storage, verifyRoleFile } from './storage.ts'

const exec = promisify(execFile)
const producer = resolve(root, 'apps/demo-producer/dist/cli.js')
const dashboard = resolve(root, 'apps/dashboard/dist/cli.js')
const action = process.argv.splice(2, 1)[0]
const host = '127.0.0.1'
const startup = z.strictObject({
  state: z.literal('LISTENING'),
  port: z.number().int().min(1).max(65535),
})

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

function service(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  name: string,
) {
  const child = fork(file, args, {
    env: { ...env, BB_SUPERVISED: '1' },
    cwd: root,
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const ended = new Promise<void>((accept) => {
    child.once('error', () => accept())
    child.once('exit', () => accept())
  })
  let timer: NodeJS.Timeout
  const ready = new Promise<number>((accept, reject) => {
    timer = setTimeout(
      () => reject(new Failure(4, name + '_START_TIMEOUT')),
      60000,
    )
    child.once('message', (message) => {
      const parsed = startup.safeParse(message)
      if (parsed.success) accept(parsed.data.port)
      else reject(new Failure(6, name + '_INVALID_STARTUP_RESPONSE'))
    })
    void ended.then(() => reject(new Failure(4, name + '_EXITED')))
  }).finally(() => clearTimeout(timer))
  return { child, ended, ready, name }
}
async function stopChild(child: ChildProcess, ended: Promise<void>) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
  try {
    await ended
  } finally {
    clearTimeout(timer)
  }
}
async function launch(loaded: Loaded) {
  const { config, directory } = loaded
  if (config.profile !== 'local-demo')
    throw new Failure(2, 'LOCAL_DEMO_PROFILE_REQUIRED')
  const checked = await validateProfile(loaded)
  const state = storage(config.profile)
  const control = await verifyRoleFile(state, 'control')
  const runtime = join(state.directory, 'apps')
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
  }
  const gateway = {
    ...common,
    BB_CONTROL_DB_URL_FILE: control,
    BB_SESSION_KEY_FILE: await serviceKey(runtime, 'session.key'),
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
  const origin =
    process.env.BB_PUBLIC_ORIGIN ?? 'http://' + host + ':' + config.gatewayPort
  const httpFlag = process.env.BB_ALLOW_LOCAL_HTTP ?? 'false'
  try {
    gatewayTransport(config.profile, origin, host, httpFlag)
  } catch {
    throw new Failure(2, 'HTTPS_OR_EXPLICIT_LOOPBACK_HTTP_REQUIRED')
  }
  const optional: NodeJS.ProcessEnv = {}
  for (const key of [
    'BB_READER_ORIGIN',
    'BB_READER_API_KEY_FILE',
    'CLOUD_ENABLED',
    'CLOUD_INSTALLATION_ID',
    'CLOUD_MODERATION_WORKSPACES_FILE',
    'CLOUD_DATABASE_URL_FILE',
    'CLOUD_PROVISION_DATABASE_URL_FILE',
    'CLOUD_TLS_CA_FILE',
  ]) {
    const value = process.env[key]
    if (value !== undefined)
      optional[key] = key.endsWith('_FILE') ? resolve(value) : value
  }
  if (
    Boolean(optional.BB_READER_ORIGIN) !==
    Boolean(optional.BB_READER_API_KEY_FILE)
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
  const receiptKey = await serviceKey(runtime, 'control-digest.key')
  const db = join(runtime, 'producer.sqlite')
  await exec(process.execPath, [producer, 'migrate', '--db', db], {
    env: common,
    timeout: 30000,
  })
  const children: ReturnType<typeof service>[] = []
  const controller = new AbortController()
  const stop = () => controller.abort()
  const stopped = new Promise<never>((_, reject) =>
    controller.signal.addEventListener(
      'abort',
      () => reject(new Failure(5, 'STOP_REQUESTED')),
      { once: true },
    ),
  )
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const drafts = service(
      producer,
      [
        'serve',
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
      ],
      producerEnv,
      'PRODUCER',
    )
    children.push(drafts)
    const port = await Promise.race([drafts.ready, stopped])
    const bff = service(
      dashboard,
      ['serve-ui'],
      {
        ...gateway,
        ...optional,
        BB_PROFILE: config.profile,
        BB_PORT: String(config.gatewayPort),
        BB_PUBLIC_ORIGIN: origin,
        BB_ALLOW_LOCAL_HTTP: httpFlag,
        BB_DEPLOYMENT_NAME:
          config.chain.mode === 'fixture'
            ? 'Локальный стенд · данные fixture'
            : 'Локальный стенд · Electra',
        BB_JOB_ORIGIN: 'http://' + host + ':' + port,
        BB_JOB_SERVICE_KEY_FILE: serviceFile,
        BB_CONTROL_DIGEST_KEY_FILE: receiptKey,
      },
      'DASHBOARD',
    )
    children.push(bff)
    const exit = drafts.ended.then(() => {
      throw new Failure(4, 'PRODUCER_EXITED')
    })
    await Promise.race([bff.ready, exit, stopped])
    const health = await Promise.race([
      fetch('http://' + host + ':' + config.gatewayPort + '/health/ready', {
        redirect: 'error',
        signal: AbortSignal.timeout(6500),
      }),
      exit,
      stopped,
    ])
    const state = await health.json()
    if (
      health.status !== 200 ||
      !z
        .object({ role: z.literal('dashboard'), state: z.literal('READY') })
        .safeParse(state).success
    )
      throw new Failure(4, 'DASHBOARD_UNREADY')
    process.stdout.write(
      JSON.stringify({
        state: 'READY',
        operationId: 'dev',
        profile: config.profile,
        origin,
        chainMode: config.chain.mode,
        services: ['demo-producer', 'dashboard'],
        configSha256: checked.data.sha256,
      }) + '\n',
    )
    await Promise.race([
      stopped,
      exit,
      bff.ended.then(() => {
        throw new Failure(4, 'DASHBOARD_EXITED')
      }),
    ])
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    for (const entry of children.reverse())
      await stopChild(entry.child, entry.ended)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  return { status: 0 as const, data: { stopped: true } }
}
await run(action === 'bootstrap-owner' ? 'owner:bootstrap' : 'dev', launch)
