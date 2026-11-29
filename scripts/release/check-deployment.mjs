import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'

const { keccak256, hashDomain } = createRequire(new URL('../../contracts/package.json', import.meta.url))('viem')
const base = process.argv[2]
const manifest = JSON.parse(readFileSync(join(base, 'configuration/deployment.json')))
const { receipt, runtimeBytecode } = JSON.parse(readFileSync(process.argv[3]))
const bytes = readFileSync(join(base, 'build/contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json'))
const artifact = JSON.parse(bytes)
const sha = (value) => createHash('sha256').update(value).digest('hex')
// Source maps can vary between incremental and clean Foundry builds. Pin the
// original deployment artifact and compare every execution-relevant field.
const originalBytes = process.argv[4] ? readFileSync(process.argv[4]) : bytes
assert.equal(sha(originalBytes), manifest.artifactSha256)
const original = JSON.parse(originalBytes)
for (const key of ['abi', 'metadata', 'methodIdentifiers']) assert.deepEqual(original[key], artifact[key])
for (const key of ['bytecode', 'deployedBytecode']) {
  const {sourceMap: originalMap, ...originalCode} = original[key]
  const {sourceMap: candidateMap, ...candidateCode} = artifact[key]
  assert.equal(typeof originalMap, 'string')
  assert.equal(typeof candidateMap, 'string')
  assert.deepEqual(originalCode, candidateCode)
}
assert.equal(sha(JSON.stringify(artifact.abi)), manifest.abiSha256)
assert.equal(artifact.metadata.compiler.version, manifest.compilerVersion)
assert.equal(artifact.metadata.settings.evmVersion, manifest.evmVersion)
assert.deepEqual(artifact.metadata.settings.optimizer, manifest.optimizer)
assert.equal(keccak256(artifact.bytecode.object), manifest.creationBytecodeHash)
assert.equal(receipt.status, '0x1')
assert.equal(receipt.transactionHash, manifest.deploymentTx)
assert.equal(receipt.blockHash, manifest.deploymentBlockHash)
assert.equal(BigInt(receipt.blockNumber).toString(), manifest.deploymentBlockNumber)
assert.equal(receipt.contractAddress.toLowerCase(), manifest.registryAddress.toLowerCase())
assert.equal(receipt.to, null)
assert.match(runtimeBytecode, /^0x(?:[0-9a-fA-F]{2})+$/)
assert.equal(keccak256(runtimeBytecode), manifest.runtimeBytecodeHash)
const runtime = Buffer.from(runtimeBytecode.slice(2), 'hex')
const compiled = Buffer.from(artifact.deployedBytecode.object.slice(2), 'hex')
assert.equal(runtime.length, compiled.length)
for (const group of Object.values(artifact.deployedBytecode.immutableReferences)) {
  for (const { start, length } of group) {
    assert(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(length) && length > 0 && start + length <= runtime.length)
    runtime.fill(0, start, start + length)
    compiled.fill(0, start, start + length)
  }
}
assert.deepEqual(runtime, compiled)
assert.equal(manifest.domainSeparator, hashDomain({
  domain: {name: 'BlobBus', version: '1', chainId: BigInt(manifest.chainId), verifyingContract: manifest.registryAddress},
  types: { EIP712Domain: [{name:'name', type:'string'}, {name:'version', type:'string'}, {name:'chainId', type:'uint256'}, {name:'verifyingContract', type:'address'}] },
}))
