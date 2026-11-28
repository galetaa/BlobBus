import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { toEventSelector, toFunctionSelector } from 'viem'
import {
  checkpointAbi,
  publicationEvents,
} from '../../packages/chain/src/publication.ts'
const { abi } = JSON.parse(
  readFileSync(
    new URL('../out/BlobBusRegistry.sol/BlobBusRegistry.json', import.meta.url),
    'utf8',
  ),
)
for (const expected of publicationEvents) {
  const compiled = abi.find(
    (entry) => entry.type === 'event' && entry.name === expected.name,
  )
  assert(compiled, expected.name)
  assert.equal(toEventSelector(compiled), toEventSelector(expected))
  assert.deepEqual(
    compiled.inputs.map((p) => [p.name, p.type, Boolean(p.indexed)]),
    expected.inputs.map((p) => [p.name, p.type, Boolean(p.indexed)]),
  )
}
const published = abi.find(
  (entry) => entry.type === 'function' && entry.name === 'publishCheckpoint',
)
assert.equal(
  toFunctionSelector(published),
  toFunctionSelector(checkpointAbi[0]),
)
assert.deepEqual(
  published.inputs[0].components.map((p) => p.name),
  checkpointAbi[0].inputs[0].components.map((p) => p.name),
)
