// Inventory the installed pnpm workspace, including its development and native dependencies.
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { TextDecoder } from 'node:util'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import { load as parseYaml } from 'js-yaml'

const root = fileURLToPath(new URL('../../', import.meta.url))
const digest = (data) => createHash('sha256').update(data).digest('hex')
const sort = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const fileName =
  /^(?:licen[cs]es?|notice|copying|copyright|third[-_ ]party[-_ ]notices?)(?:$|[.-])/i
async function notices(dir) {
  const files = []
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort(
    (a, b) => sort(a.name, b.name),
  )) {
    if (entry.isFile() && fileName.test(entry.name)) files.push(entry.name)
    if (entry.isDirectory() && /^licen[cs]es$/i.test(entry.name)) {
      for (const f of (
        await readdir(join(dir, entry.name), { withFileTypes: true })
      ).sort((a, b) => sort(a.name, b.name))) {
        if (f.isFile()) files.push(entry.name + '/' + f.name)
      }
    }
  }
  return Promise.all(
    files.map(async (name) => ({
      name,
      bytes: await readFile(join(dir, name)),
    })),
  )
}
function license(pkg) {
  const declarations = Array.isArray(pkg.licenses)
    ? pkg.licenses
    : [pkg.license]
  return declarations
    .map((v) => (typeof v === 'string' ? v : v?.type))
    .filter(Boolean)
}
async function inventory(withM0) {
  const graph = [],
    locks = [],
    integrities = new Map()
  for (const dir of withM0 ? ['.', 'infra/m0'] : ['.']) {
    const cwd = join(root, dir)
    const bytes = await readFile(join(cwd, 'pnpm-lock.yaml'))
    if (
      !bytes.equals(await readFile(join(cwd, 'node_modules/.pnpm/lock.yaml')))
    )
      throw new Error(
        'Installed lockfile differs from ' + join(dir, 'pnpm-lock.yaml'),
      )
    locks.push({
      name:
        dir === '.' ? 'blobbus:lockfile:sha256' : 'blobbus:m0-lockfile:sha256',
      value: digest(bytes),
    })
    for (const [name, pkg] of Object.entries(
      parseYaml(bytes.toString('utf8')).packages,
    )) {
      const sri = pkg.resolution.integrity
      if (integrities.has(name) && integrities.get(name) !== sri)
        throw new Error('Conflicting lockfile integrity for ' + name)
      integrities.set(name, sri)
    }
    graph.push(
      ...JSON.parse(
        execFileSync('pnpm', ['list', '-r', '--depth', 'Infinity', '--json'], {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          encoding: 'utf8',
        }),
      ),
    )
  }
  const roots = new Map(
    graph.map((r) => [resolve(r.path), relative(root, r.path) || '.']),
  )
  const folders = new Map(),
    components = new Map(),
    edges = new Map(),
    licenses = new Map(),
    skipped = new Set()
  async function load(path) {
    let canonical
    try {
      canonical = await realpath(path)
    } catch (e) {
      if (e.code === 'ENOENT') return null
      throw e
    }
    if (folders.has(canonical)) return folders.get(canonical)
    const pkg = JSON.parse(
      await readFile(join(canonical, 'package.json'), 'utf8'),
    )
    const dir = roots.get(canonical),
      workspace = dir !== undefined
    const ref = workspace
      ? 'workspace:' + dir
      : 'pkg:npm/' +
        pkg.name.split('/').map(encodeURIComponent).join('/') +
        '@' +
        encodeURIComponent(pkg.version)
    const obj = {
      'bom-ref': ref,
      type:
        workspace && (dir === '.' || dir.startsWith('apps/'))
          ? 'application'
          : 'library',
      name: pkg.name,
      ...(pkg.version ? { version: pkg.version } : {}),
      ...(!workspace ? { purl: ref } : {}),
    }
    if (!workspace) {
      const sri = integrities.get(pkg.name + '@' + pkg.version)
      if (!sri) throw new Error('Missing pinned integrity for ' + ref)
      obj.hashes = sri.split(/\s+/).map((value) => {
        const m = /^sha(1|256|384|512)-([A-Za-z0-9+/]+=*)$/.exec(value)
        if (!m) throw new Error('Unrecognized lockfile integrity for ' + ref)
        return {
          alg: 'SHA-' + m[1],
          content: Buffer.from(m[2], 'base64').toString('hex'),
        }
      })
      const declared = license(pkg)
      if (declared.length)
        obj.licenses = declared.map((name) => ({ license: { name } }))
      const copied = await notices(canonical)
      const record = { declared, files: copied }
      if (licenses.has(ref)) {
        const prior = licenses.get(ref)
        if (JSON.stringify(record) !== JSON.stringify(prior))
          throw new Error('Conflicting installed license material for ' + ref)
      } else licenses.set(ref, record)
    }
    const item = { ref, pkg }
    folders.set(canonical, item)
    components.set(ref, obj)
    if (!edges.has(ref)) edges.set(ref, new Set())
    return item
  }
  for (const importer of graph) {
    const declared = JSON.parse(
      await readFile(join(importer.path, 'package.json'), 'utf8'),
    )
    const listed = {
      ...importer.dependencies,
      ...importer.devDependencies,
      ...importer.optionalDependencies,
    }
    for (const name of Object.keys({
      ...declared.dependencies,
      ...declared.devDependencies,
    }))
      if (
        !Object.hasOwn(listed, name) &&
        !Object.hasOwn(declared.optionalDependencies ?? {}, name)
      )
        throw new Error(
          'Incomplete installation for ' + importer.name + ' / ' + name,
        )
  }
  const pending = graph.map((node) => ({ node }))
  while (pending.length) {
    const { node, parent, alias, optional } = pending.pop()
    const item = await load(node.path)
    if (!item) {
      if (!parent || !optional)
        throw new Error(
          'Required installed dependency missing: ' + String(alias),
        )
      skipped.add(node.from + '@' + node.version)
      continue
    }
    if (parent && parent.ref !== item.ref) edges.get(parent.ref).add(item.ref)
    for (const group of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ]) {
      for (const [key, child] of Object.entries(node[group] ?? {}))
        pending.push({
          node: child,
          parent: item,
          alias: key,
          optional:
            group === 'optionalDependencies' ||
            Object.hasOwn(item.pkg.optionalDependencies ?? {}, key) ||
            item.pkg.peerDependenciesMeta?.[key]?.optional === true,
        })
    }
  }
  const main = components.get('workspace:.')
  if (!main) throw new Error('Missing root workspace')
  main.properties = [
    ...locks,
    {
      name: 'blobbus:package-manager',
      value: JSON.parse(await readFile(join(root, 'package.json')))
        .packageManager,
    },
    { name: 'blobbus:platform', value: process.platform + '/' + process.arch },
  ]
  for (const ref of components.keys())
    if (ref.startsWith('workspace:') && ref !== main['bom-ref'])
      edges.get(main['bom-ref']).add(ref)
  const imageRefs = new Set()
  const compose = parseYaml(
    await readFile(join(root, 'infra/compose/compose.yaml'), 'utf8'),
  )
  const devnet = parseYaml(
    await readFile(join(root, 'infra/m0/devnet.yaml'), 'utf8'),
  )
  const images = [
    ...Object.values(compose.services).map((service) => service.image),
    ...devnet.participants.flatMap((p) => [p.el_image, p.cl_image]),
    devnet.ethereum_genesis_generator_params.image,
  ]
  for (const image of images) {
    const pinned = /^([^@]+)@sha256:([a-f0-9]{64})$/.exec(image)
    if (!pinned) throw new Error('Unpinned image in Compose or M0')
    const [, name, sha] = pinned,
      ref = 'oci:' + name + '@sha256:' + sha
    imageRefs.add(ref)
    components.set(ref, {
      type: 'container',
      'bom-ref': ref,
      name,
      version: 'sha256:' + sha,
      hashes: [{ alg: 'SHA-256', content: sha }],
    })
    edges.get(main['bom-ref']).add(ref)
  }
  const order = [...components.keys()].sort(sort)
  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: { component: main },
    components: order
      .filter((id) => id !== main['bom-ref'])
      .map((id) => components.get(id)),
    dependencies: [...edges.keys()]
      .sort(sort)
      .map((ref) => ({ ref, dependsOn: [...edges.get(ref)].sort(sort) })),
  }
  const noticesText = []
  for (const [id, entry] of [...licenses].sort(([a], [b]) => sort(a, b))) {
    noticesText.push(
      id,
      'Declared license: ' + (entry.declared.join(', ') || 'unreported'),
    )
    if (!entry.files.length)
      noticesText.push(
        'No separate notice file found at the package root or in its licenses directory.',
      )
    for (const file of entry.files) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)
      noticesText.push(file.name + ' (sha256 ' + digest(file.bytes) + ')', text)
    }
    noticesText.push('')
  }
  const absentNotices = [...licenses]
    .filter(([, v]) => !v.files.length)
    .map(([id]) => id)
    .sort(sort)
  const absentLicenses = [...licenses]
    .filter(([, v]) => !v.declared.length)
    .map(([id]) => id)
    .sort(sort)
  return {
    bom,
    absentNotices,
    absentLicenses,
    notices: noticesText.join('\n') + '\n',
    packages: licenses.size,
    workspaces: roots.size,
    images: imageRefs.size,
    uninstalledOptional: [...skipped].sort(sort),
  }
}
async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  const withM0 = args[0] === '--with-m0'
  if (withM0) args.shift()
  if (args.length !== 1 || !args[0])
    throw new Error('Provide the output directory for the SBOM and notices')
  const dest = resolve(args[0]),
    report = await inventory(withM0)
  const files = {
    'bom.cdx.json': JSON.stringify(report.bom, null, 2) + '\n',
    'third-party-notices.txt': report.notices,
  }
  const summary = {
    format: 'CycloneDX 1.6',
    workspaces: report.workspaces,
    installedPackages: report.packages,
    pinnedImages: report.images,
    packagesWithoutSeparateNotices: report.absentNotices,
    packagesWithoutLicenseDeclaration: report.absentLicenses,
    uninstalledOptional: report.uninstalledOptional,
    sha256: Object.fromEntries(
      Object.entries(files).map(([name, data]) => [name, digest(data)]),
    ),
  }
  files['inventory.json'] = JSON.stringify(summary, null, 2) + '\n'
  await mkdir(dirname(dest), { recursive: true })
  let exists = true
  try {
    await lstat(dest)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    exists = false
  }
  if (exists) {
    for (const [name, data] of Object.entries(files))
      if (!Buffer.from(data).equals(await readFile(join(dest, name))))
        throw new Error(
          'Different inventory already exists in the output directory',
        )
  } else {
    const stage = await mkdtemp(join(dirname(dest), '.' + basename(dest) + '-'))
    try {
      for (const [name, data] of Object.entries(files))
        await writeFile(join(stage, name), data, { flag: 'wx' })
      await rename(stage, dest)
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
  console.log(JSON.stringify(summary))
}
await main()
