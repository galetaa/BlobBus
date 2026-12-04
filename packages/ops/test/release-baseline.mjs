// Extract a digest-pinned historical *module* runtime for the native transition
// rehearsal. External packages resolve to the current patched dependency tree;
// that deliberate difference is recorded and is not an old-release qualification.
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
export async function historicalReleaseRuntime(directory) {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const { stdout } = await execute('python3', ['-B',
    join(root, 'packages/ops/test/historical_modules.py'), 'restore',
    join(root, 'packages/ops/test/fixtures/historical-modules-78ee25a.tar.gz'), directory,
  ], { maxBuffer: 1048576, timeout: 30000 })
  const metadata = JSON.parse(stdout), modules = join(directory, 'node_modules'), installed = new Map()
  await mkdir(join(modules, '@blobbus'), { recursive: true, mode: 0o700 })
  const packages = ['apps/publisher', ...(await readdir(join(directory, 'packages'))).map(name => 'packages/' + name)]
  const external = []
  for (const path of packages) {
    const document = JSON.parse(await readFile(join(directory, path, 'package.json')))
    if (!document.name.startsWith('@blobbus/')) throw Error('HISTORICAL_PACKAGE_SCOPE_MISMATCH')
    await symlink(join(directory, path), join(modules, document.name), 'dir')
    for (const [name, wanted] of Object.entries(document.dependencies ?? {})) {
      if (name.startsWith('@blobbus/')) continue
      const actual = await realpath(join(root, path, 'node_modules', name))
      const version = JSON.parse(await readFile(join(actual, 'package.json'))).version
      if (installed.has(name) && installed.get(name) !== actual) throw Error('HISTORICAL_DEPENDENCY_AMBIGUOUS')
      if (!installed.has(name)) {
        await mkdir(dirname(join(modules, name)), { recursive: true, mode: 0o700 })
        await symlink(actual, join(modules, name), 'dir'); installed.set(name, actual)
      }
      external.push({ package: document.name, dependency: name, historicalDeclaration: wanted, actualVersion: version })
    }
  }
  metadata.externalDependencies = external
  await writeFile(join(directory, 'baseline-provenance.json'), JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  return metadata
}
