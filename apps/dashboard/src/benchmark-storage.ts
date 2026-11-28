import { constants } from 'node:fs'
import { access, lstat, mkdir, statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function benchmarkDirectory(stand: string) {
  const base =
    process.env.BB_BENCHMARK_RUN_DIR ??
    join(
      process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
      'blobbus',
      'benchmark-runs',
    )
  return join(base, stand)
}
export async function reviewStorage(directory: string, minimum: bigint) {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const meta = await lstat(directory)
    if (
      !meta.isDirectory() ||
      meta.uid !== process.getuid?.() ||
      (meta.mode & 0o077) !== 0
    )
      throw Error('Unsafe run directory')
    await access(directory, constants.W_OK | constants.X_OK)
    const fs = await statfs(directory, { bigint: true })
    const available = fs.bavail * fs.bsize
    return {
      state: available < minimum ? 'INSUFFICIENT' : 'AVAILABLE',
      availableBytes: String(available),
    }
  } catch {
    return { state: 'UNAVAILABLE', availableBytes: null }
  }
}
