import assert from 'node:assert/strict'
import { load } from 'js-yaml'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
const exec = promisify(execFile),
  root = fileURLToPath(new URL('../../', import.meta.url))
test('release inventory describes the installed package versions, scoped dependency graph, image pins and collected notices', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'bb-inventory-')),
    output = join(base, 'bundle')
  t.after(() => rm(base, { recursive: true, force: true }))
  const run = () =>
    exec(process.execPath, ['scripts/release/inventory.mjs', output], {
      cwd: root,
    })
  const first = JSON.parse((await run()).stdout)
  const { stdout } = await exec('pnpm', ['licenses', 'list', '--json'], {
    cwd: root,
    maxBuffer: 8 * 1024 * 1024,
  })
  const declared = new Set(
    Object.values(JSON.parse(stdout))
      .flat()
      .flatMap((p) => p.versions.map((v) => p.name + '@' + v)),
  )
  const raw = await readFile(join(output, 'bom.cdx.json'))
  assert.equal(
    createHash('sha256').update(raw).digest('hex'),
    first.sha256['bom.cdx.json'],
  )
  const bom = JSON.parse(raw),
    external = bom.components.filter((c) => c.purl)
  assert.deepEqual(
    new Set(external.map((c) => c.name + '@' + c.version)),
    declared,
  )
  const ids = new Set(
    [bom.metadata.component, ...bom.components].map((c) => c['bom-ref']),
  )
  assert.equal(ids.size, bom.components.length + 1)
  for (const item of bom.dependencies) {
    assert.ok(ids.has(item.ref) && item.dependsOn.every((ref) => ids.has(ref)))
  }
  const hashSizes = {
    'SHA-1': 40,
    'SHA-256': 64,
    'SHA-384': 96,
    'SHA-512': 128,
  }
  for (const component of external) {
    for (const hash of component.hashes) {
      assert.equal(hash.content.length, hashSizes[hash.alg])
      assert.match(hash.content, /^[a-f0-9]+$/)
    }
  }
  const compose = load(await readFile(join(root, 'infra/compose/compose.yaml'), 'utf8'))
  const postgres = bom.components.find(
    (component) => component['bom-ref'] === 'oci:' + compose.services.postgres.image,
  )
  assert.equal(postgres?.type, 'container')
  assert.deepEqual(postgres.hashes, [
    { alg: 'SHA-256', content: compose.services.postgres.image.split('@sha256:')[1] },
  ])
  assert.ok(
    bom.dependencies.some(
      (d) =>
        d.ref === 'workspace:apps/dashboard' &&
        d.dependsOn.includes('workspace:packages/config'),
    ),
  )
  assert.ok(!raw.toString().includes(root))
  const notices = await readFile(join(output, 'third-party-notices.txt'))
  assert.equal(
    createHash('sha256').update(notices).digest('hex'),
    first.sha256['third-party-notices.txt'],
  )
  assert.deepEqual(JSON.parse((await run()).stdout), first)
  await writeFile(join(output, 'third-party-notices.txt'), 'existing output')
  await assert.rejects(run())
  assert.equal(
    await readFile(join(output, 'third-party-notices.txt'), 'utf8'),
    'existing output',
  )
})
