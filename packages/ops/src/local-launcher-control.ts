import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { link, lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { z } from 'zod'
import { Failure } from './failure.ts'

const record = z.strictObject({
  version: z.literal(1), instance: z.uuid(), pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535), token: z.string().regex(/^[a-f0-9]{64}$/),
})
type Record = z.infer<typeof record>
const filename = (directory: string) => join(directory, 'launcher.json')
async function readRecord(directory: string): Promise<Record | undefined> {
  try {
    const file = filename(directory), info = await lstat(file)
    if (!info.isFile() || info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 || info.size > 4096)
      throw new Failure(5, 'UNSAFE_LAUNCHER_STATE')
    return record.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    if (error instanceof Failure) throw error
    throw new Failure(5, 'INVALID_LAUNCHER_STATE')
  }
}
function processExists(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    return true
  }
}
async function removeOwned(directory: string, instance: string) {
  if ((await readRecord(directory))?.instance === instance)
    await rm(filename(directory), { force: true })
}

/** A private loopback control channel avoids guessing or killing a process by port/PID. */
export async function localLauncherControl(
  directory: string,
  stop: () => void,
  status: () => { ready: boolean; origin: string; localOrigin?: string; services: string[] },
) {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Failure(5, 'UNSAFE_APPLICATION_DIRECTORY')
  if (await readRecord(directory)) throw new Failure(5, 'LOCAL_LAUNCHER_ALREADY_RECORDED')
  const instance = randomUUID(), token = randomBytes(32).toString('hex')
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Content-Type', 'application/json')
    const authorization = request.headers.authorization
    if (request.headers.origin || typeof authorization !== 'string' ||
      !/^Bearer [a-f0-9]{64}$/.test(authorization) ||
      !timingSafeEqual(Buffer.from(authorization.slice(7), 'hex'), Buffer.from(token, 'hex'))) {
      response.writeHead(403).end('{}')
      return
    }
    if (request.method === 'GET' && request.url === '/status') {
      response.end(JSON.stringify({ instance, state: status().ready ? 'READY' : 'STARTING', ...status() }))
    } else if (request.method === 'POST' && request.url === '/stop') {
      response.end(JSON.stringify({ instance, state: 'STOP_REQUESTED' }))
      setImmediate(stop)
    } else response.writeHead(404).end('{}')
  })
  server.requestTimeout = 5000
  server.headersTimeout = 5000
  server.maxHeadersCount = 16
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Failure(4, 'LOCAL_CONTROL_UNAVAILABLE')
  const stage = join(directory, '.launcher-' + instance)
  try {
    await writeFile(stage, JSON.stringify({ version: 1, instance, token, port: address.port, pid: process.pid }), { flag: 'wx', mode: 0o600 })
    await link(stage, filename(directory))
  } catch {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Failure(5, 'LOCAL_LAUNCHER_ALREADY_RECORDED')
  } finally {
    await rm(stage, { force: true })
  }
  return {
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await removeOwned(directory, instance)
    },
  }
}

export async function controlLocalLauncher(directory: string, action: 'status' | 'stop') {
  const saved = await readRecord(directory)
  if (!saved) return { state: 'STOPPED', running: false }
  if (!processExists(saved.pid)) {
    // The managed launcher verifies orphaned children against this record.
    if (action === 'stop' && process.env.BB_MAIN_DEMO_RECOVER_STALE === '1')
      throw new Failure(4, 'LOCAL_LAUNCHER_UNREACHABLE')
    if (action === 'stop') await removeOwned(directory, saved.instance)
    return { state: 'STOPPED', running: false, staleState: action !== 'stop' }
  }
  let result: Response
  try {
    result = await fetch(`http://127.0.0.1:${saved.port}/${action}`, {
      method: action === 'stop' ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + saved.token },
      redirect: 'error', signal: AbortSignal.timeout(3000),
    })
    const body = z.object({ instance: z.uuid(), state: z.string() }).passthrough().parse(await result.json())
    if (!result.ok || body.instance !== saved.instance) throw new Error('MISMATCH')
    if (action === 'status') {
      const view = z.object({ state: z.enum(['READY', 'STARTING']), ready: z.boolean(), origin: z.string(), localOrigin: z.string().optional(), services: z.array(z.string()) }).parse(body)
      return { ...view, running: true }
    }
  } catch {
    throw new Failure(4, 'LOCAL_LAUNCHER_UNREACHABLE')
  }
  const deadline = Date.now() + 35000
  while (Date.now() < deadline) {
    if ((await readRecord(directory))?.instance !== saved.instance)
      return { state: 'STOPPED', running: false }
    await pause(100)
  }
  throw new Failure(4, 'LOCAL_LAUNCHER_STOP_PENDING')
}
