// Start a shipped Node worker, observe its supervisor IPC handshake and bound
// fault milestones by the demo RTO. Each caller supplies only its runtime env.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout, clearTimeout } from 'node:timers'

export function restartWorker(entry, action, env) {
  const child = fork(entry, [action], {
    env: { ...env, BB_SUPERVISED: '1' },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let lastError = '',
    announced = false
  child.stderr.on('data', (chunk) => {
    lastError = (lastError + chunk.toString()).slice(-200)
  })
  const exit = once(child, 'exit')
  const ready = Promise.withResolvers()
  child.on('message', (message) => {
    if (message.state === 'RUNNING') {
      announced = true
      ready.resolve(performance.now())
    }
  })
  async function observe(milestone) {
    let timer
    try {
      return await Promise.race([
        milestone,
        exit.then(() => {
          throw Error('Worker exited before milestone: ' + lastError)
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Error('Worker recovery deadline: ' + lastError)),
            60000,
          )
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  async function close() {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    await exit
  }
  return {
    child,
    exit,
    ready: ready.promise,
    announced: () => announced,
    observe,
    close,
  }
}
