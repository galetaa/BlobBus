import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

const textFile = (path) => readFileSync(path, 'utf8').trim()
const cmd = (name, ...args) =>
  execFileSync(name, args, { encoding: 'utf8' }).trim()

// Controllers need not be enabled on every leaf. Linux enforces ancestor quotas.
function inheritedLimit(directory, file, compare) {
  const root = '/sys/fs/cgroup'
  let effective = file === 'cpu.max' ? 'max 100000' : 'max'
  for (;;) {
    const path = join(directory, file)
    if (existsSync(path)) {
      const value = textFile(path)
      if (
        !value.startsWith('max') &&
        (effective.startsWith('max') || compare(value) < compare(effective))
      )
        effective = value
    }
    if (directory === root) return effective
    if (!directory.startsWith(root + '/'))
      throw new Error('Invalid cgroup v2 path')
    directory = dirname(directory)
  }
}

export function hostProfile() {
  const cgroup = resolve(
    '/sys/fs/cgroup',
    '.' + textFile('/proc/self/cgroup').split('0::')[1],
  )
  const pgdir = process.env.PGHOST
  const disk = cmd('findmnt', '-no', 'SOURCE', '--target', pgdir)
  const profile = {
    cpuQuota: inheritedLimit(cgroup, 'cpu.max', (value) => {
      const [quota, period] = value.split(' ').map(Number)
      return quota / period
    }),
    cpuModel: cpus()[0]?.model ?? null,
    swapMaxBytes: inheritedLimit(cgroup, 'memory.swap.max', Number),
    memoryMaxBytes: inheritedLimit(cgroup, 'memory.max', Number),
    cpuAffinity: /^Cpus_allowed_list:\s*(.+)$/m.exec(
      textFile('/proc/self/status'),
    )[1],
    logicalCpus: cmd('nproc'),
    fsType: cmd('findmnt', '-no', 'FSTYPE', '--target', pgdir),
    disk,
    rotational: disk.startsWith('/dev/')
      ? cmd('lsblk', '-ndo', 'ROTA', disk)
      : null,
    node: process.version,
  }
  const referenceSize =
    profile.cpuQuota.split(' ')[0] / profile.cpuQuota.split(' ')[1] === 4 &&
    profile.memoryMaxBytes === String(8 * 1024 ** 3) &&
    profile.logicalCpus === '4' &&
    profile.rotational === '0'
  return { profile, referenceSize, cgroup }
}
