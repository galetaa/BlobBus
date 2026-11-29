// All executable dependencies resolve from the verifier's installed workspace.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import process from 'node:process'
import { load } from 'js-yaml'

const base = process.argv[2]
const bytes = (name) => readFileSync(join(base, name))
const document = (name) => JSON.parse(bytes(name))
const yaml = (name) => load(bytes('source/' + name).toString('utf8'))
const inventory = document('inventory/inventory.json')
const bom = document('inventory/bom.cdx.json')
const notices = bytes('inventory/third-party-notices.txt').toString('utf8')
assert.equal(bom.bomFormat, 'CycloneDX')
assert.equal(bom.specVersion, '1.6')
const main = bom.metadata.component
assert.equal(main['bom-ref'], 'workspace:.')
const properties = Object.fromEntries(
  main.properties.map((p) => [p.name, p.value]),
)
assert.equal(
  properties['blobbus:package-manager'],
  document('source/package.json').packageManager,
)
const locks = new Map()
const packages = new Map()
const workspaces = new Set()
for (const [prefix, key] of [
  ['', 'lockfile'],
  ['infra/m0/', 'm0-lockfile'],
]) {
  const name = prefix + 'pnpm-lock.yaml'
  assert.equal(
    properties['blobbus:' + key + ':sha256'],
    createHash('sha256')
      .update(bytes('source/' + name))
      .digest('hex'),
  )
  const lock = yaml(name)
  locks.set(prefix, lock)
  for (const importer of Object.keys(lock.importers)) {
    workspaces.add(
      'workspace:' +
        (importer === '.' ? prefix.slice(0, -1) || '.' : prefix + importer),
    )
  }
  for (const [id, value] of Object.entries(lock.packages)) {
    packages.set(id, value.resolution.integrity)
  }
}
const devnet = yaml('infra/m0/devnet.yaml')
const images = new Set(
  [
    ...Object.values(yaml('infra/compose/compose.yaml').services).map(
      (s) => s.image,
    ),
    ...devnet.participants.flatMap((p) => [p.el_image, p.cl_image]),
    devnet.ethereum_genesis_generator_params.image,
  ].map((pin) => 'oci:' + pin),
)
const seenImages = new Set()
const seenWorkspaces = new Set()
const external = new Set()
const all = new Set()
const noticesRefs = new Set(
  notices.split('\n').filter((l) => l.startsWith('pkg:npm/')),
)
for (const component of [main, ...bom.components]) {
  const ref = component['bom-ref']
  assert(!all.has(ref))
  all.add(ref)
  if (ref.startsWith('workspace:')) {
    seenWorkspaces.add(ref)
  } else if (component.type === 'container') {
    assert.match(component.version, /^sha256:[a-f0-9]{64}$/)
    assert.equal(ref, 'oci:' + component.name + '@' + component.version)
    assert.deepEqual(component.hashes, [
      { alg: 'SHA-256', content: component.version.slice(7) },
    ])
    seenImages.add(ref)
  } else {
    const sri = packages.get(component.name + '@' + component.version)
    assert(sri)
    assert.deepEqual(
      component.hashes,
      sri.split(/\s+/).map((pin) => {
        const [, bits, value] = /^sha(1|256|384|512)-(.+)$/.exec(pin)
        return {
          alg: 'SHA-' + bits,
          content: Buffer.from(value, 'base64').toString('hex'),
        }
      }),
    )
    assert.equal(ref, component.purl)
    external.add(ref)
  }
}
assert.deepEqual(seenImages, images)
assert.deepEqual(seenWorkspaces, workspaces)
assert.deepEqual(noticesRefs, external)
assert.equal(inventory.workspaces, workspaces.size)
assert.equal(inventory.pinnedImages, images.size)
assert.equal(inventory.installedPackages, external.size)
const graph = new Map(bom.dependencies.map((dep) => [dep.ref, dep.dependsOn]))
assert.equal(graph.size, bom.dependencies.length)
assert.deepEqual(new Set(graph.keys()), new Set([...workspaces, ...external]))
const reachable = new Set()
const pending = ['workspace:.']
while (pending.length) {
  const ref = pending.pop()
  assert(all.has(ref))
  if (reachable.has(ref)) continue
  reachable.add(ref)
  pending.push(...(graph.get(ref) ?? []))
}
assert.deepEqual(reachable, all)

// Validate every required edge reachable from the pinned importers. Merely
// checking that the SBOM is internally connected permits deletion of a leaf.
for (const [prefix, lock] of locks) {
  const expanded = new Set()
  const edges = (parent, folder, deps, optional) => {
    for (const [alias, ref] of Object.entries(deps ?? {})) {
      const version = typeof ref === 'string' ? ref : ref.version
      let target, key
      if (version.startsWith('link:')) {
        target =
          'workspace:' + posix.normalize(posix.join(folder, version.slice(5)))
      } else {
        key = Object.hasOwn(lock.snapshots, alias + '@' + version)
          ? alias + '@' + version
          : version
        assert(Object.hasOwn(lock.snapshots, key))
        const id = key.split('(')[0]
        const split = id.lastIndexOf('@')
        const name = id.slice(0, split)
        target =
          'pkg:npm/' +
          name.split('/').map(encodeURIComponent).join('/') +
          '@' +
          encodeURIComponent(id.slice(split + 1))
        if (optional && !all.has(target)) continue
      }
      if (target !== parent)
        assert(
          graph.get(parent)?.includes(target),
          'missing pinned edge ' + parent + ' -> ' + target,
        )
      if (!key || expanded.has(key)) continue
      expanded.add(key)
      edges(target, folder, lock.snapshots[key].dependencies, false)
      edges(target, folder, lock.snapshots[key].optionalDependencies, true)
    }
  }
  for (const [importer, values] of Object.entries(lock.importers)) {
    const folder = posix.join(prefix || '.', importer).replace(/\/$/, '')
    const parent = 'workspace:' + folder
    for (const kind of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ]) {
      edges(parent, folder, values[kind], kind === 'optionalDependencies')
    }
  }
}
