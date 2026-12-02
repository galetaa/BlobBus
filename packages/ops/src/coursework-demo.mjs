// Destructive lifecycle for the coursework's disposable, built-in fixture only.
// Direct pnpm infra:* and custom/live profiles retain their original semantics.
import { execFile, spawn } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { performance } from 'node:perf_hooks'
import { setTimeout as pause } from 'node:timers/promises'

const exec = promisify(execFile)
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const profile = 'local-demo'
const args = ['--profile', profile, '--json']
const branch = 'main'
const legacyName = /^blobbus-local-demo-[a-f0-9]{16}$/
const knownServices = new Set(['postgres', 'minio', 'postgres-bootstrap', 'archive-bootstrap'])
const stage = (message) => process.stderr.write('[main demo] ' + message + '\n')
const pnpm = () => process.env.BB_COURSEWORK_PNPM || 'pnpm'
const node = () => process.env.BB_COURSEWORK_NODE || process.execPath
export const projectFor = (directory) => 'blobbus-local-demo-' + createHash('sha256').update(directory).digest('hex').slice(0, 16)
export const stateBase = (home = homedir()) => resolve(home, '.local/state/blobbus-main')
async function info(path) {
  try { return await lstat(path) }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}
async function privateDir(path, optional = false) {
  const stat = await info(path)
  if (!stat && optional) return false
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || await realpath(path) !== path)
    throw Error('UNSAFE_COURSEWORK_DIRECTORY: ' + path)
  return true
}
export function assertFixture(config) {
  if (config?.profile !== profile || config.chain?.mode !== 'fixture' || config.consumer || config.publisherSender || config.producerDelivery || config.gatewayPort !== 3000 || config.application?.sha256 !== '18fb7a8fcdca2d45795dcb38e107bc1ed11fb28ac5268584bfc31d213b2ffe11')
    throw Error('COURSEWORK_BUILTIN_FIXTURE_REQUIRED')
}
async function command(file, argv, env) {
  const child = spawn(file, argv, { cwd: root, env, stdio: 'inherit' })
  // Preparation remains synchronous; forward interruptions to this child only.
  let interrupted = false
  const interrupt = () => { interrupted = true; child.kill('SIGINT') }
  const terminate = () => { interrupted = true; child.kill('SIGTERM') }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    const result = await new Promise((accept, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => accept({ code, signal }))
    })
    if (interrupted) throw Error('COURSEWORK_INTERRUPTED')
    if (result.code !== 0) {
      const error = Error('COURSEWORK_COMMAND_FAILED: ' + basename(file) + ' ' + argv.slice(0, 2).join(' ') + ' (' + (result.signal ?? result.code) + ')')
      error.exitCode = result.code
      throw error
    }
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

// Read only complete structured reports from the log of this launch. Explicit
// read offsets must not move the shared stdout/stderr write position.
async function launcherReport(log) {
  const { size } = await log.stat()
  const offset = Math.max(0, size - 65536)
  const buffer = Buffer.alloc(size - offset)
  const { bytesRead } = await log.read(buffer, 0, buffer.length, offset)
  const entries = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)
  entries.pop() // an unfinished record is not a readiness signal
  if (offset > 0) entries.shift()
  let report
  for (const entry of entries) {
    try {
      const value = JSON.parse(entry)
      if (value?.operationId !== 'dev') continue
      if (value.state === 'FAILED' && (value.profile === profile || value.profile === undefined)) {
        report = { state: 'FAILED', code: typeof value.code === 'string' && /^[A-Z0-9_]{1,160}$/.test(value.code) ? value.code : 'LAUNCHER_FAILED' }
      } else if (value.profile === profile && value.state === 'READY' && value.chainMode === 'fixture' && typeof value.origin === 'string' && Array.isArray(value.services) && value.services.includes('dashboard') && value.services.includes('demo-producer')) {
        report = value
      }
    } catch { /* warnings and incomplete/unstructured lines are not READY */ }
  }
  return report
}

/** Start the existing supervisor in a new OS session, with no inherited TTY or
 * output pipes. Only return success after that supervisor's own API + JS/CSS
 * readiness report. It retains its authenticated local stop/status channel. */
export async function launchBackground(s, file, argv, env, { timeoutMs = 180000, stopTimeoutMs = 45000 } = {}) {
  await privateDir(s.directory)
  const runtime = join(s.directory, 'apps')
  await mkdir(runtime, { recursive: true, mode: 0o700 })
  await privateDir(runtime)
  const logPath = join(runtime, 'launcher.log')
  const temporary = join(runtime, '.launcher-log-' + randomUUID())
  // Atomic replacement, not truncation through a possibly substituted symlink.
  const log = await open(temporary, 'wx+', 0o600)
  let child, spawnError
  let interrupted = false
  const interrupt = () => { interrupted = true }
  const alive = () => child && !spawnError && child.exitCode === null && child.signalCode === null
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    await rename(temporary, logPath)
    child = spawn(file, argv, {
      cwd: root, env, detached: true, stdio: ['ignore', log.fd, log.fd],
    })
    child.once('error', (error) => { spawnError = error })
    const deadline = performance.now() + timeoutMs
    while (true) {
      const report = await launcherReport(log)
      if (interrupted) throw Error('COURSEWORK_INTERRUPTED')
      if (spawnError) throw Error('COURSEWORK_BACKGROUND_SPAWN_FAILED')
      if (report?.state === 'FAILED') throw Error(report.code)
      if (!alive()) throw Error('COURSEWORK_BACKGROUND_EXITED')
      if (report?.state === 'READY') {
        process.stdout.write(JSON.stringify(report) + '\n')
        stage('Application running in the background. Use make stop to stop it or make logs to view the log.')
        return report
      }
      if (performance.now() >= deadline) throw Error('COURSEWORK_BACKGROUND_START_TIMEOUT')
      await pause(100)
    }
  } catch (error) {
    // On an aborted startup terminate only the child we created, never a PID
    // from a stale file or another service on port 3000. Let its existing
    // signal handler close workers and remove its private launcher record.
    if (alive()) {
      child.kill('SIGTERM')
      const deadline = performance.now() + stopTimeoutMs
      while (alive() && performance.now() < deadline) await pause(100)
      if (alive()) {
        const pending = Error('COURSEWORK_BACKGROUND_STOP_PENDING: the lifecycle lock is still held. Run make status and check the log at ' + logPath)
        pending.retainLifecycleLock = true
        throw pending
      }
    }
    throw Error((error instanceof Error ? error.message : 'COURSEWORK_BACKGROUND_FAILED') + '. See log: ' + logPath)
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    // No parent-side pipe or IPC listener keeps the invocation alive.
    child?.unref()
    try { await log.close() }
    finally { await rm(temporary, { force: true }) }
  }
}
async function capture(file, argv, env = process.env) {
  try { return (await exec(file, argv, { cwd: root, env, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim() }
  catch { throw Error('COURSEWORK_QUERY_FAILED: ' + file + ' ' + argv.slice(0, 2).join(' ')) }
}
export function demoEnv(directory, env = process.env) {
  // No external migration target is permitted in a destructive demo start.
  const selected = { ...env, BB_INFRA_STATE_DIR: dirname(directory), BB_ENV: profile }
  delete selected.BB_CONFIG_FILE
  delete selected.BB_MIGRATION_DB_URL_FILE
  delete selected.BB_MIGRATION_TLS_CA_FILE
  return selected
}
function state(directory) {
  return { directory, project: projectFor(directory) }
}
function composeArgs(s, platform = process.platform) {
  return ['compose', '--env-file', '/dev/null', '--file', resolve(root, platform === 'darwin' ? 'infra/compose/compose.macos.yaml' : 'infra/compose/compose.yaml'), '--project-name', s.project, '--profile', profile]
}
const filter = (project) => ['--filter', 'label=com.docker.compose.project=' + project]
const lines = (text) => text.split(/\r?\n/).filter(Boolean)
async function resources(s, query = capture) {
  const containers = lines(await query('docker', ['ps', '-aq', ...filter(s.project)]))
  const volumes = lines(await query('docker', ['volume', 'ls', '-q', ...filter(s.project)]))
  const networks = lines(await query('docker', ['network', 'ls', '-q', ...filter(s.project)]))
  return { containers, volumes, networks }
}
async function inspectContainers(ids, query = capture) {
  return ids.length ? JSON.parse(await query('docker', ['inspect', ...ids])) : []
}
export function verifyContainers(project, containers) {
  if (!legacyName.test(project)) throw Error('INVALID_COURSEWORK_PROJECT')
  for (const c of containers) {
    const labels = c.Config?.Labels ?? {}
    if (labels['com.docker.compose.project'] !== project || !knownServices.has(labels['com.docker.compose.service']))
      throw Error('FOREIGN_COMPOSE_CONTAINER: ' + project)
  }
}
export function legacyDirectory(project, containers, home) {
  verifyContainers(project, containers)
  // Legacy identities predate branch-specific state. Require provenance
  // from this checkout before touching a historical project's resources.
  const manifests = ['compose.yaml', 'compose.macos.yaml'].map(file => resolve(root, 'infra/compose', file))
  if (!containers.length || containers.some(c => !manifests.includes(c.Config.Labels['com.docker.compose.project.config_files'])))
    throw Error('LEGACY_CHECKOUT_NOT_VERIFIED: ' + project)
  const candidates = new Set()
  for (const c of containers) for (const mount of c.Mounts ?? []) {
    if (mount.Type !== 'bind' || typeof mount.Source !== 'string') continue
    if (mount.Destination === '/var/run/postgresql' && basename(mount.Source) === 'socket') candidates.add(dirname(mount.Source))
    if (mount.Destination === '/run/secrets/db_admin' && basename(mount.Source) === 'db_admin' && basename(dirname(mount.Source)) === 'credentials') candidates.add(dirname(dirname(mount.Source)))
  }
  if (candidates.size !== 1) throw Error('LEGACY_DIRECTORY_NOT_VERIFIED: ' + project)
  const [directory] = candidates
  const allowed = ['blobbus', 'blobbus-clean'].map(name => join(home, '.local/state', name, profile))
  if (!allowed.includes(directory) || projectFor(directory) !== project)
    throw Error('LEGACY_DIRECTORY_NOT_VERIFIED: ' + project)
  return directory
}
async function verifyLegacyState(directory) {
  // A deleted host directory is harmless when the exact container mounts
  // and project hash already identify it. Never traverse a replacement path.
  if (!await privateDir(directory, true)) return
  await privateDir(join(directory, 'credentials'))
  const key = join(directory, 'credentials/db_admin')
  const stat = await info(key)
  if (!stat?.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o337) !== 0 || stat.size !== 64 || !/^[a-f0-9]{64}$/.test(await readFile(key, 'utf8')))
    throw Error('LEGACY_CREDENTIALS_NOT_VERIFIED: ' + directory)
}
// A Python build may omit pidfd even when the kernel supports it. Probe the
// current process with signal 0 before handing any installation to the helper.
export async function selectRecoveryPython(candidates = ['python3', '/usr/bin/python3']) {
  const probe = [
    'import os, signal, sys',
    'if sys.platform != "linux" or sys.version_info < (3, 9): sys.exit(1)',
    'fd = os.pidfd_open(os.getpid())',
    'try: signal.pidfd_send_signal(fd, 0)',
    'finally: os.close(fd)',
  ].join('\n')
  for (const candidate of candidates) {
    try {
      await exec(candidate, ['-I', '-B', '-c', probe], { timeout: 5000 })
      return candidate
    } catch { /* Try the next interpreter before any recovery action. */ }
  }
  throw Error('COURSEWORK_RECOVERY_REQUIRES_LINUX_PIDFD: Python 3.9+ with working os.pidfd_open and signal.pidfd_send_signal is required. Checked: ' + candidates.join(', '))
}

async function recoverLauncher(s, invoke) {
  const home = await realpath(homedir())
  // Only the fixed built-in demo. Never signal old/live/custom deployments.
  if (process.platform !== 'linux' || s.directory !== join(stateBase(home), profile))
    return false
  stage('Control channel unavailable. Checking the previous launcher before recovery.')
  const python = await selectRecoveryPython()
  await invoke(python, ['-I', '-B', 'packages/ops/src/coursework-recover.py', s.directory], demoEnv(s.directory))
}
async function stopLauncher(s, invoke, recover) {
  if (!await info(join(s.directory, 'apps/launcher.json'))) return
  await privateDir(s.directory)
  await privateDir(join(s.directory, 'apps'))
  try {
    const env = demoEnv(s.directory)
    if (process.platform === 'linux' && s.directory === join(stateBase(await realpath(homedir())), profile))
      env.BB_MAIN_DEMO_RECOVER_STALE = '1'
    await invoke(node(), ['packages/ops/src/dev.ts', 'stop', ...args], env)
  } catch (error) {
    if (error?.exitCode !== 4) throw error
    if (await recover(s, invoke) === false) throw error
  }
  if (await info(join(s.directory, 'apps/launcher.json'))) throw Error('COURSEWORK_LAUNCHER_NOT_STOPPED')
}
// All Docker operations select the exact Compose project. No global pruning.
export async function tearDown(s, destroy, { query = capture, invoke = command, remove = rm, recover = recoverLauncher } = {}) {
  if (basename(s.directory) !== profile || resolve(s.directory) !== s.directory || s.project !== projectFor(s.directory)) throw Error('COURSEWORK_PROJECT_IDENTITY_MISMATCH')
  const hasState = await privateDir(s.directory, true)
  const existing = await resources(s, query)
  verifyContainers(s.project, await inspectContainers(existing.containers, query))
  const expectedVolumes = [s.project + '_pgdata', s.project + '_objects']
  if (existing.volumes.some((name) => !expectedVolumes.includes(name))) throw Error('FOREIGN_COMPOSE_VOLUME: ' + s.project)
  // Compose down also knows the resource names from its manifest. Refuse an
  // unlabelled volume with a colliding name, rather than delete or reuse it.
  const allVolumeNames = lines(await query('docker', ['volume', 'ls', '-q']))
  if (expectedVolumes.some((name) => allVolumeNames.includes(name) && !existing.volumes.includes(name))) throw Error('UNOWNED_COMPOSE_VOLUME: ' + s.project)
  const networkNames = lines(await query('docker', ['network', 'ls', '--format', '{{.Name}}']))
  if (networkNames.includes(s.project + '_storage') && !existing.networks.length) throw Error('UNOWNED_COMPOSE_NETWORK: ' + s.project)
  await stopLauncher(s, invoke, recover)
  if (existing.containers.length || existing.volumes.length || existing.networks.length) {
    const env = { ...demoEnv(s.directory), BB_STORAGE_STATE: s.directory, BB_HOST_GID: String(process.getgid()) }
    await invoke('docker', [...composeArgs(s), 'down', '--timeout', '20', '--remove-orphans', ...(destroy ? ['--volumes'] : [])], env)
  }
  const remaining = await resources(s, query)
  if (!destroy && existing.volumes.some((name) => !remaining.volumes.includes(name))) throw Error('COURSEWORK_VOLUME_NOT_PRESERVED: ' + s.project)
  if (remaining.containers.length || remaining.networks.length || (destroy && remaining.volumes.length)) throw Error('COURSEWORK_RESOURCES_REMAIN: ' + s.project)
  // Delete host-side SQLite, keys, receipts and benchmark journals only AFTER
  // the exact containers and volumes have gone. Preserve everything on stop.
  if (destroy && hasState) {
    await privateDir(s.directory)
    await remove(s.directory, { recursive: true, force: true })
  }
  stage((destroy ? 'Removed containers, volumes and local state: ' : 'Stopped and retained local data: ') + s.project)
}
function gatewayPort(env) {
  const value = env.BB_MAIN_DEMO_PORT ?? '3000'
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) throw Error('INVALID_DEMO_PORT')
  return Number(value)
}
async function freePort(port) {
  const server = createServer()
  try {
    await new Promise((accept, reject) => { server.once('error', reject); server.listen({ host: '0.0.0.0', port, exclusive: true }, accept) })
    await new Promise((accept, reject) => server.close((error) => error ? reject(error) : accept()))
  } catch (error) { throw Error(error.code === 'EADDRINUSE' ? 'PORT_' + port + '_IN_USE: run ss -ltnp to identify the process using the port. It is still running.' : 'PORT_PREFLIGHT_FAILED') }
}
async function lock(base) {
  const path = join(base, '.lifecycle.lock')
  let file
  try { file = await open(path, 'wx', 0o600) }
  catch (error) { if (error.code === 'EEXIST') throw Error('COURSEWORK_LIFECYCLE_BUSY: another start or stop is in progress, or a previous run left a lock'); throw error }
  await file.writeFile(String(process.pid) + '\n')
  await file.close()
  let released = false
  return async () => { if (!released) { released = true; await rm(path) } }
}
export async function startSequence(s, fresh, env, { query = capture, invoke = command, checkPort = freePort, launch = launchBackground, recover = recoverLauncher } = {}) {
  // First stop the previous application, but do not erase data if the build
  // fails or an unrelated process occupies the port.
  const port = gatewayPort(env)
  await tearDown(s, false, { query, invoke, recover })
  await checkPort(port)
  stage('Building the application')
  if (!await info(join(root, 'node_modules'))) await invoke(pnpm(), ['install', '--frozen-lockfile'], env)
  await invoke(pnpm(), ['--silent', '--filter', '@blobbus/dashboard...', '--filter', '@blobbus/demo-producer...', '--filter', '@blobbus/demo-consumer...', '--filter', '@blobbus/publisher...', '--filter', '@blobbus/reader...', 'run', 'build'], env)
  if (fresh) await tearDown(s, true, { query, invoke, recover })
  stage('Preparing PostgreSQL and MinIO')
  await invoke(node(), ['packages/ops/src/compose.ts', 'up', ...args], env)
  await invoke(node(), ['packages/ops/src/migrate.ts', ...args], env)
  if (fresh) {
    stage('Creating sample job drafts')
    const config = JSON.parse(await readFile(resolve(root, 'infra/profiles/local-demo.json'), 'utf8'))
    assertFixture(config)
    const app = config.application
    const db = join(s.directory, 'apps/producer.sqlite')
    await mkdir(dirname(db), { recursive: true, mode: 0o700 })
    await privateDir(dirname(db))
    await invoke(node(), ['apps/demo-producer/dist/cli.js', 'migrate', '--db', db], env)
    await invoke(node(), ['apps/demo-producer/dist/cli.js', 'seed-coursework', '--db', db, '--manifest', resolve(root, 'infra/profiles', app.manifest), '--sha256', app.sha256, '--schemas', resolve(root, 'infra/profiles', app.schemas), '--pending-limit', '64'], { ...env, BB_COURSEWORK_SEED: '1' })
  }
  stage('Starting the dashboard in the background and checking its JavaScript and CSS before reporting readiness')
  await launch(s, node(), ['packages/ops/src/dev.ts', 'serve', ...args], env)
}
async function main() {
  const [action, ...projects] = process.argv.slice(2)
  if (!['start', 'resume', 'stop', 'down', 'legacy-down'].includes(action) || (action === 'legacy-down' ? !projects.length : projects.length)) throw Error('INVALID_COURSEWORK_ACTION')
  if (await capture('git', ['branch', '--show-current']) !== branch) throw Error('MAIN_BRANCH_REQUIRED')
  if (process.env.BB_CONFIG_FILE) throw Error('CUSTOM_CONFIG_NOT_ALLOWED_FOR_COURSEWORK_RESET')
  const dockerHost = process.env.DOCKER_CONTEXT
    ? await capture('docker', ['context', 'inspect', process.env.DOCKER_CONTEXT, '--format', '{{.Endpoints.docker.Host}}'])
    : process.env.DOCKER_HOST || await capture('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
  if (!dockerHost.startsWith('unix://')) throw Error('LOCAL_DOCKER_SOCKET_REQUIRED')
  const home = await realpath(homedir())
  const base = stateBase(home)
  if (resolve(process.env.BB_INFRA_STATE_DIR ?? base) !== base) throw Error('COURSEWORK_STATE_MISMATCH')
  const s = state(join(base, profile))
  assertFixture(JSON.parse(await readFile(resolve(root, 'infra/profiles/local-demo.json'), 'utf8')))
  if (['start', 'resume'].includes(action) && (process.env.BB_MIGRATION_DB_URL_FILE || process.env.BB_MIGRATION_TLS_CA_FILE)) throw Error('EXTERNAL_MIGRATION_CONFIGURATION_NOT_ALLOWED')
  if (['start', 'resume'].includes(action) && process.env.BB_TAILSCALE_HTTP === 'true') {
    const ip = await capture('tailscale', ['ip', '-4'])
    const parts = ip.split('.').map(Number)
    if (!/^100\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(ip) || parts[1] < 64 || parts[1] > 127 || parts.some((part) => part > 255)) throw Error('TAILSCALE_IPV4_REQUIRED')
  }
  await mkdir(base, { recursive: true, mode: 0o700 })
  await privateDir(base)
  const release = await lock(base)
  let retainLock = false
  try {
    if (action === 'legacy-down') {
      const selected = []
      for (const name of new Set(projects)) {
        if (!legacyName.test(name)) throw Error('INVALID_LEGACY_PROJECT: ' + name)
        const existing = await resources({ project: name })
        if (!existing.containers.length && !existing.volumes.length && !existing.networks.length) {
          stage('Legacy Docker resources are already absent: ' + name)
          continue
        }
        const directory = legacyDirectory(name, await inspectContainers(existing.containers), home)
        if (await info(join(directory, 'apps/launcher.json'))) throw Error('LEGACY_LAUNCHER_ACTIVE: ' + name)
        await verifyLegacyState(directory)
        selected.push(state(directory))
      }
      for (const item of selected) await tearDown(item, true)
    } else if (action === 'stop' || action === 'down') await tearDown(s, action === 'down')
    else await startSequence(s, action === 'start', demoEnv(s.directory))
  } catch (error) {
    retainLock = error?.retainLifecycleLock === true
    throw error
  } finally { if (!retainLock) await release() }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write('[main demo] ' + (error instanceof Error ? error.message : 'FAILED') + '\n'); process.exitCode = 4 })
}
