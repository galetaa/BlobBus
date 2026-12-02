import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

const textFile = (path) => readFileSync(path, 'utf8').trim()
const cmd = (name, ...args) =>
  execFileSync(name, args, { encoding: 'utf8' }).trim()

// Controllers need not be enabled on every leaf. Linux enforces ancestor quotas.
function inheritedLimit(directory, file, compare) {
  const root = '/sys/fs/cgroup'
  let effective = file === 'cpu.max' ? 'max 100000' : 'max'
  let observed = false
  for (;;) {
    const path = join(directory, file)
    if (existsSync(path)) {
      observed = true
      const value = textFile(path)
      if (
        !value.startsWith('max') &&
        (effective.startsWith('max') || compare(value) < compare(effective))
      )
        effective = value
    }
    if (directory === root) return observed ? effective : 'unobserved'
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
  // PGHOST is a connection address, not a storage path. In TCP mode it can be
  // 127.0.0.1; even a Unix socket directory can be on a different filesystem.
  // Ask the actual disposable server, then match the harness's directory when
  // supplied. A client-side path override must never qualify the wrong disk.
  const observed = cmd(
    'psql',
    '-XAtq',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'bb_test_admin',
    '-c',
    'SHOW data_directory',
  )
  if (!isAbsolute(observed))
    throw new Error('Invalid PostgreSQL data directory')
  const pgdir = realpathSync(observed)
  if (
    process.env.BB_TEST_PG_DATA_DIR &&
    realpathSync(process.env.BB_TEST_PG_DATA_DIR) !== pgdir
  )
    throw new Error('PostgreSQL data directory differs from the test harness')
  const disk = cmd('findmnt', '-no', 'SOURCE', '--target', pgdir)
  let rotational = null
  if (disk.startsWith('/dev/')) {
    try {
      const value = cmd('lsblk', '-ndo', 'ROTA', disk)
      if (value === '0' || value === '1') rotational = value
    } catch {
      // Sandboxed hosts may expose the mount without its block-device sysfs.
      // Keep the storage qualification unknown instead of guessing SSD.
    }
  }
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
    postgresDataDirectory: pgdir,
    storageSource: 'SHOW data_directory from the connected test PostgreSQL',
    fsType: cmd('findmnt', '-no', 'FSTYPE', '--target', pgdir),
    disk,
    rotational,
    node: process.version,
  }
  const referenceSize =
    profile.cpuQuota.split(' ')[0] / profile.cpuQuota.split(' ')[1] === 4 &&
    profile.memoryMaxBytes === String(8 * 1024 ** 3) &&
    profile.logicalCpus === '4' &&
    profile.rotational === '0'
  return { profile, referenceSize, cgroup }
}
