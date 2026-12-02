import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A local network comparison executes more code than a simulated policy. All
// actual participants, receipt/reader SDKs, archive code and SQL migrations are
// included. Missing builds fail closed; ordinary publisher startup does not
// call this helper when the private comparison profile is absent.
export function networkRuntimeFingerprint() {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const files: Record<string, string> = {}
  const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
  const parts = ['apps/benchmark-runner', 'apps/publisher', 'apps/reader', 'apps/dashboard',
    'packages/chain', 'packages/config', 'packages/protocol', 'packages/scheduler',
    'packages/db', 'packages/sdk', 'packages/archive', 'packages/observability']
  for (const part of parts) {
    const base = join(root, part, 'dist'), names = readdirSync(base, { recursive: true, encoding: 'utf8' }).filter(n => n.endsWith('.js')).sort()
    if (!names.length) throw Error('NETWORK_RUNTIME_BUILD_MISSING')
    for (const name of names) files[part + '/dist/' + name] = hash(readFileSync(join(base, name)))
  }
  for (const name of readdirSync(join(root, 'packages/db/migrations'), { recursive: true, encoding: 'utf8' }).filter(n => n.endsWith('.sql')).sort())
    files['packages/db/migrations/' + name] = hash(readFileSync(join(root, 'packages/db/migrations', name)))
  const lockfileSha256 = hash(readFileSync(join(root, 'pnpm-lock.yaml')))
  const inventory = { version: 'bb1-network-runtime-v1', node: process.version, lockfileSha256,
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) }
  return { ...inventory, runtimeSha256: hash(JSON.stringify(inventory)) }
}
