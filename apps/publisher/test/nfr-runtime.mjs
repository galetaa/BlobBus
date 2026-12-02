import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const components = ['apps/publisher', ...[
  'archive', 'chain', 'config', 'db', 'observability', 'protocol', 'scheduler',
].map(name => 'packages/' + name)]

export function runtimeIdentity() {
  const files = {}
  function walk(directory) {
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && /\.(?:js|mjs|cjs|sql)$/.test(entry.name))
        files[relative(root, path)] = createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  }
  for (const component of components) {
    walk(join(root, component, 'dist'))
    if (component === 'packages/db') walk(join(root, component, 'migrations'))
  }
  // Comparator modules are imported by dispatch even when the optional research
  // hook is disabled. Follow their relative imports, not unrelated benchmark
  // CLI outputs which another campaign may build while admission is seeding.
  function module(path) {
    const name = relative(root, path)
    if (files[name]) return
    const source = readFileSync(path, 'utf8')
    files[name] = createHash('sha256').update(source).digest('hex')
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"](\.[^'"]+)['"]/g))
      module(resolve(dirname(path), match[1]))
  }
  for (const file of ['amfs.js', 'baselines.js', 'core-profile.js', 'network-runtime.js'])
    module(join(root, 'apps/benchmark-runner/dist', file))
  for (const path of ['pnpm-lock.yaml', 'apps/benchmark-runner/package.json',
    ...components.map(component => component + '/package.json')])
    files[path] = createHash('sha256').update(readFileSync(join(root, path))).digest('hex')
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
  return {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    trackedChanges: Boolean(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'],
      { cwd: root, encoding: 'utf8' }).trim()),
    sha256: createHash('sha256').update(JSON.stringify(sorted)).digest('hex'),
    files: sorted,
  }
}

export function changedRuntime(before, after) {
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter(path => before.files[path] !== after.files[path]).sort()
}
