import { createHash } from 'node:crypto'
import { readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

// PID reuse, another boot, and a different container must not identify the
// wrong worker. Only a reader in the original procfs context can prove exit.
function context() {
  return createHash('sha256')
    .update(readFileSync('/proc/sys/kernel/random/boot_id'))
    .update(readlinkSync('/proc/self/ns/pid'))
    .digest('hex')
}
function processState(pid: number) {
  const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
  if (!/^[0-9]+$/.test(fields[19] ?? '')) throw Error('INVALID_PROCESS_STATE')
  return { state: fields[0], startTicks: fields[19]! }
}
const identity = z.object({
  context: z.string().regex(/^[0-9a-f]{64}$/),
  pid: z.number().int().positive(),
  startTicks: z.string().regex(/^[0-9]+$/),
})
export function workerIdentity() {
  try {
    return {
      context: context(),
      pid: process.pid,
      startTicks: processState(process.pid).startTicks,
    }
  } catch {
    return null
  }
}
export function workerState(dir: string): 'LIVE' | 'EXITED' | 'UNKNOWN' {
  try {
    const owner = identity.parse(
      JSON.parse(readFileSync(join(dir, 'worker.json'), 'utf8')),
    )
    if (owner.context !== context()) return 'UNKNOWN'
    try {
      const actual = processState(owner.pid)
      return actual.startTicks === owner.startTicks &&
        actual.state !== 'Z' &&
        actual.state !== 'X'
        ? 'LIVE'
        : 'EXITED'
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'EXITED'
        : 'UNKNOWN'
    }
  } catch {
    return 'UNKNOWN'
  }
}
