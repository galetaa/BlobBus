// Extract a digest-pinned historical *module* runtime for the native transition
// rehearsal. External packages resolve to the current patched dependency tree;
// that deliberate difference is recorded and is not an old-release qualification.
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
export const baselineArchiveSha256 = '2280dbd5525cf7c5a587f8f6545fd25d6e8dddce534f1b30753fbd2803e765e2'
const manifestSha256 = '9d2de3f1ec05543f18e879b9bd087aaa5e54c790fe8357ef0da7d1f00afa55b5'
const extract = String.raw`
import hashlib,json,pathlib,sys,tarfile
archive,output,expected_archive,expected_manifest=sys.argv[1:]
output=pathlib.Path(output)
with open(archive,'rb') as f:
    digest=hashlib.file_digest(f,'sha256').hexdigest()
if digest!=expected_archive: raise ValueError('HISTORICAL_ARCHIVE_INTEGRITY_FAILED')
with tarfile.open(archive,'r:gz') as bundle:
    contents=bundle.extractfile('./release.json').read()
    if hashlib.sha256(contents).hexdigest()!=expected_manifest: raise ValueError('HISTORICAL_MANIFEST_INTEGRITY_FAILED')
    manifest=json.loads(contents)
    if manifest['commit']!='78ee25a045712d1d5334f5e93a2c5436db013a1f': raise ValueError('HISTORICAL_COMMIT_MISMATCH')
    files={}
    for member in bundle:
        path=member.name.removeprefix('./')
        if not path.startswith(('source/packages/','source/apps/publisher/','build/packages/','build/apps/publisher/')): continue
        if member.isdir(): continue
        parts=pathlib.PurePosixPath(path).parts
        if not member.isfile() or '..' in parts or path.startswith('/') or member.size>33554432: raise ValueError('UNSAFE_HISTORICAL_MEMBER')
        if parts[0]=='source' and not (path.endswith('/package.json') or '/migrations/' in path or '/schemas/' in path): continue
        if parts[0]=='build' and '/dist/' not in path: continue
        data=bundle.extractfile(member).read()
        sha=hashlib.sha256(data).hexdigest()
        if manifest['files'].get(path)!=sha or path in files: raise ValueError('HISTORICAL_MEMBER_INTEGRITY_FAILED')
        target=output.joinpath(*parts[1:]); target.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        with target.open('xb') as f: f.write(data)
        target.chmod(0o600); files[path]=sha
    metadata={'format':'blobbus-historical-module-runtime-v1','commit':manifest['commit'],
        'archiveSha256':digest,'manifestSha256':expected_manifest,'files':files,
        'scope':'Exact retained publisher/database/workspace modules with current patched external dependencies'}
    print(json.dumps(metadata))
`

export async function historicalReleaseRuntime(directory) {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const { stdout } = await execute('python3', ['-B', '-c', extract,
    join(root, 'infra/evidence/release-electra-78ee25a/candidate.tar.gz'), directory,
    baselineArchiveSha256, manifestSha256], { maxBuffer: 1048576, timeout: 30000 })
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
