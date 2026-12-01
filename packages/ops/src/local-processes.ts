import { fork, type ChildProcess } from 'node:child_process'
import { z } from 'zod'
import { Failure, root } from './profile.ts'

const listening = z.object({
  state: z.literal('LISTENING'),
  port: z.number().int().min(1).max(65535),
})
const dashboardFailure = /^DASHBOARD_START_FAILED_(?:CONFIGURATION|DATABASE|AUTHENTICATION|GATEWAY|CLOUD|HTTP_API|WEB_ASSETS|LISTEN|RUNNING)_(?:EADDRINUSE|EADDRNOTAVAIL|EACCES|ECONNREFUSED|ENOENT|ETIMEDOUT|28P01|42501|MIGRATION_INCOMPATIBLE|MIGRATION_DOWNGRADE_UNSUPPORTED|HTTPS_ORIGIN_REQUIRED|LOOPBACK_REQUIRED|TAILSCALE_HTTP_BIND_REQUIRED|INVALID_SETUP_KEY_FILE|INVALID_BFF_ORIGIN|FAILED)$/
const working = z.object({ state: z.literal('RUNNING'), port: z.number().int().min(1).max(65535).optional() })
type Entry = { name: string; child: ChildProcess; ended: Promise<void> }

export class LocalProcesses {
  private readonly entries: Entry[] = []
  private readonly ended: Promise<Failure>
  private reason?: Failure
  private finish!: (reason: Failure) => void
  readonly stop = () => this.finish(new Failure(5, 'STOP_REQUESTED'))
  constructor() {
    this.ended = new Promise((resolve) => {
      this.finish = (reason) => {
        if (!this.reason) {
          this.reason = reason
          resolve(reason)
        }
      }
    })
    process.once('SIGINT', this.stop)
    process.once('SIGTERM', this.stop)
  }
  get names() {
    return this.entries.map((entry) => entry.name)
  }
  async wait<T>(task: Promise<T>): Promise<T> {
    return Promise.race([
      task,
      this.ended.then((reason) => {
        throw reason
      }),
    ])
  }
  async untilStopped() {
    throw await this.ended
  }
  private async start<T>(
    name: string,
    file: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (this.reason) throw this.reason
    const child = fork(file, args, {
      env: { ...env, BB_SUPERVISED: '1' },
      cwd: root,
      execArgv: [],
      stdio: ['ignore', 'ignore', name === 'dashboard' ? 'pipe' : 'ignore', 'ipc'],
    })
    let diagnostic: string | undefined
    let pending = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      if (pending.length > 1024) pending = ''
      for (const line of lines) if (dashboardFailure.test(line)) diagnostic = line
    })
    // close is after stderr has drained. No raw child output is forwarded.
    const ended = new Promise<void>((resolve) => {
      child.once('error', () => resolve())
      child.once('close', () => resolve())
    })
    this.entries.push({ name, child, ended })
    void ended.then(() =>
      this.finish(
        new Failure(4, diagnostic ?? name.toUpperCase().replaceAll('-', '_') + '_EXITED'),
      ),
    )
    let timer: NodeJS.Timeout | undefined
    try {
      return await this.wait(
        new Promise<T>((resolve, reject) => {
          timer = setTimeout(
            () => reject(new Failure(4, 'SERVICE_START_TIMEOUT')),
            60000,
          )
          child.once('message', (message) => {
            const parsed = schema.safeParse(message)
            if (parsed.success) resolve(parsed.data)
            else reject(new Failure(6, 'INVALID_STARTUP_RESPONSE'))
          })
        }),
      )
    } finally {
      clearTimeout(timer)
    }
  }
  async http(
    name: string,
    file: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) {
    const { port } = await this.start(name, file, args, env, listening)
    return 'http://127.0.0.1:' + port
  }
  async worker(
    name: string,
    file: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) {
    const { port } = await this.start(name, file, args, env, working)
    return port ? `http://127.0.0.1:${port}` : undefined
  }
  async close() {
    try {
      for (const { child, ended } of this.entries.reverse()) {
        if (child.exitCode !== null || child.signalCode !== null) continue
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
        try {
          await ended
        } finally {
          clearTimeout(timer)
        }
      }
    } finally {
      process.off('SIGINT', this.stop)
      process.off('SIGTERM', this.stop)
    }
  }
}
