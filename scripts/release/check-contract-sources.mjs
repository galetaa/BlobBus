import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

const verifier = fileURLToPath(new URL('../../contracts/', import.meta.url))
const { keccak256 } = createRequire(join(verifier, 'package.json'))('viem')
const base = process.argv[2]
const artifact = JSON.parse(
  readFileSync(
    join(base, 'build/contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json'),
  ),
)
const metadata = artifact.metadata
assert.deepEqual(metadata.settings.compilationTarget, {
  'src/BlobBusRegistry.sol': 'BlobBusRegistry',
})
const sources = Object.keys(metadata.sources)
assert(
  sources.includes('src/BlobBusRegistry.sol') &&
    sources.includes('src/IBlobBusRegistry.sol'),
)
for (const name of sources) {
  const dependency = name.startsWith('node_modules/@openzeppelin/contracts/')
  assert(dependency || name.startsWith('src/'))
  assert(
    name.endsWith('.sol') &&
      name
        .split('/')
        .every(
          (part) => /^[\w@.-]+$/.test(part) && part !== '..' && part !== '.',
        ),
  )
  const root = dependency ? verifier : join(base, 'source/contracts')
  assert.equal(
    keccak256(readFileSync(join(root, name))),
    metadata.sources[name].keccak256,
  )
}
