import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  createPublicClient,
  http,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from 'viem'
import { z } from 'zod'

const digest = z.custom<Hex>(
  (value) => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value),
)
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/)
const manifestSchema = z.object({
  chainId: decimal,
  genesisHash: digest,
  registryAddress: z.custom<Address>(
    (value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value),
  ),
  deploymentTx: digest,
  deploymentBlockNumber: decimal,
  firstScanBlock: decimal,
  deploymentBlockHash: digest,
  runtimeBytecodeHash: digest,
  creationBytecodeHash: digest,
  domainSeparator: digest,
  eip712Name: z.literal('BlobBus'),
  eip712Version: z.literal('1'),
  codecVersion: z.literal(1),
  magic: z.literal('0x424c4f4242555331'),
  maxPayloadBytes: z.literal(8192),
  maxRecords: z.literal(256),
  maxBatchBytes: z.literal(126972),
})
async function verify() {
  assert(process.argv.length === 3 || process.argv.length === 4)
  const url = new URL(process.env.M0_EL ?? '')
  assert(
    url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash,
  )
  const manifest = manifestSchema.parse(
    JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8')),
  )
  const client = createPublicClient({
    transport: http(url.origin, {
      retryCount: 0,
      fetchOptions: { redirect: 'error' },
    }),
  })
  assert.equal(
    BigInt(await client.request({ method: 'eth_chainId' })).toString(),
    manifest.chainId,
  )
  assert.equal(
    (await client.getBlock({ blockNumber: 0n })).hash,
    manifest.genesisHash,
  )
  const blockNumber = BigInt(manifest.deploymentBlockNumber)
  assert.equal(manifest.firstScanBlock, manifest.deploymentBlockNumber)
  const receipt = await client.getTransactionReceipt({
    hash: manifest.deploymentTx,
  })
  assert.equal(receipt.status, 'success')
  assert.equal(receipt.blockNumber, blockNumber)
  assert.equal(receipt.blockHash, manifest.deploymentBlockHash)
  assert.equal(
    receipt.contractAddress?.toLowerCase(),
    manifest.registryAddress.toLowerCase(),
  )
  const block = await client.getBlock({ blockNumber })
  assert.equal(block.hash, receipt.blockHash)
  assert.equal(
    block.transactions[receipt.transactionIndex],
    manifest.deploymentTx,
  )
  const creation = await client.getTransaction({ hash: manifest.deploymentTx })
  assert.equal(creation.to, null)
  assert.equal(keccak256(creation.input), manifest.creationBytecodeHash)
  const code = await client.getCode({ address: manifest.registryAddress, blockNumber })
  assert(code && code !== '0x')
  assert.equal(keccak256(code), manifest.runtimeBytecodeHash)
  const separator = await client.readContract({
    address: manifest.registryAddress,
    abi: parseAbi(['function domainSeparator() view returns (bytes32)']),
    functionName: 'domainSeparator',
  })
  assert.equal(separator, manifest.domainSeparator)
  if (process.argv[3]) {
    const raw = await client.request({
      method: 'eth_getTransactionReceipt',
      params: [manifest.deploymentTx],
    })
    assert.equal(raw?.blockHash, receipt.blockHash)
    assert.equal(raw?.transactionHash, manifest.deploymentTx)
    assert.equal((await client.getBlock({ blockNumber })).hash, receipt.blockHash)
    writeFileSync(process.argv[3], JSON.stringify({receipt: raw, runtimeBytecode: code}, null, 2) + '\n', {flag: 'wx'})
  }
}
verify()
  .then(() => console.log('Registry identity verified'))
  .catch((error: unknown) => {
    console.error(
      'Registry verification failed',
      error instanceof Error ? error.name : 'UnknownError',
    )
    process.exitCode = 1
  })
