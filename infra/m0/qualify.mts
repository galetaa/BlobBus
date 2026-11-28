import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import kzg from 'c-kzg'
import {
  bytesToHex,
  commitmentToVersionedHash,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  stringToHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import {
  fixedHex,
  initializeKzg,
  sample,
  sampleBlob,
  verifySidecar,
} from './probe.mts'

const require = createRequire(import.meta.url)
const chainId = 4311928
function endpoint(name: string) {
  const url = new URL(process.env[name] ?? '')
  assert(
    url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      !url.username &&
      !url.password &&
      url.port &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash,
    name,
  )
  return url.origin
}

async function run() {
  const el = endpoint('M0_EL')
  const cl = endpoint('M0_CL')
  async function beacon<T>(path: string, schema: z.ZodType<T>) {
    const response = await fetch(cl + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    assert(response.ok, `beacon request failed (HTTP ${response.status})`)
    return schema.parse(await response.json())
  }

  const chain = defineChain({
    id: chainId,
    name: 'BlobBus M0',
    nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [el] } },
  })
  const transport = http(el, {
    retryCount: 0,
    fetchOptions: { redirect: 'error' },
  })
  const rpc = createPublicClient({ chain, transport, pollingInterval: 1000 })
  assert.equal(await rpc.getChainId(), chainId)
  const genesis = await rpc.getBlock({ blockNumber: 0n })
  const spec = (
    await beacon(
      '/eth/v1/config/spec',
      z.object({ data: z.record(z.string(), z.unknown()) }),
    )
  ).data
  const integerString = z.string().regex(/^\d+$/)
  assert.equal(spec.DEPOSIT_CHAIN_ID, String(chainId))
  assert.equal(spec.ELECTRA_FORK_EPOCH, '0')
  assert.equal(spec.FULU_FORK_EPOCH, '18446744073709551615')
  const clGenesis = (
    await beacon(
      '/eth/v1/beacon/genesis',
      z.object({
        data: z.object({
          genesis_time: integerString,
          genesis_validators_root: z.string(),
        }),
      }),
    )
  ).data
  const version = await beacon(
    '/eth/v1/node/version',
    z.object({ data: z.object({ version: z.string() }) }),
  )
  const blockSchema = z.object({
    version: z.literal('electra'),
    execution_optimistic: z.literal(false),
    data: z.object({
      message: z.object({
        body: z.object({
          execution_payload: z.object({ block_hash: z.string() }),
        }),
      }),
    }),
  })
  const head = await beacon('/eth/v2/beacon/blocks/head', blockSchema)
  const headHash = fixedHex(
    head.data.message.body.execution_payload.block_hash,
    32,
  )
  assert.equal((await rpc.getBlock({ blockHash: headHash })).hash, headHash)
  const setupSha256 = initializeKzg()
  const account = privateKeyToAccount(
    fixedHex(readFileSync(process.env.M0_KEY_FILE!, 'utf8').trim(), 32),
  )
  const wallet = createWalletClient({ account, chain, transport })
  assert(
    (await rpc.getBalance({ address: account.address })) > 0n,
    'unfunded devnet payer',
  )
  const data = bytesToHex(sample)
  const requests = [
    { type: 'eip1559', data },
    {
      type: 'eip4844',
      data: stringToHex('BB-001'),
      blobs: [bytesToHex(sampleBlob())],
      kzg,
      maxFeePerBlobGas: 1000000000n,
    },
  ] as const
  const transactions = []
  for (const request of requests) {
    const hash =
      request.type === 'eip4844'
        ? await wallet.sendTransaction({
            ...request,
            blobs: [...request.blobs],
            to: account.address,
          })
        : await wallet.sendTransaction({ ...request, to: account.address })
    console.error(`submitted ${request.type} ${hash}`)
    const receipt = await rpc.waitForTransactionReceipt({
      hash,
      timeout: 120000,
    })
    assert.equal(receipt.status, 'success')
    const tx = await rpc.getTransaction({ hash })
    assert.equal(tx.type, request.type)
    assert.equal(tx.input, request.data)
    assert.equal(tx.blockHash, receipt.blockHash)
    const block = await rpc.getBlock({ blockNumber: receipt.blockNumber })
    assert.equal(block.hash, receipt.blockHash)
    assert.equal(block.transactions[receipt.transactionIndex], hash)
    let retrieval
    if (tx.type === 'eip4844') {
      assert.equal(tx.blobVersionedHashes.length, 1)
      const slot =
        (block.timestamp - BigInt(clGenesis.genesis_time)) /
        BigInt(integerString.parse(spec.SECONDS_PER_SLOT))
      const consensusBlock = await beacon(
        '/eth/v2/beacon/blocks/' + slot,
        blockSchema,
      )
      assert.equal(
        consensusBlock.data.message.body.execution_payload.block_hash,
        block.hash,
      )
      const { data: sidecars } = await beacon(
        '/eth/v1/beacon/blob_sidecars/' + slot,
        z.object({
          data: z.array(
            z.object({
              blob: z.string(),
              kzg_commitment: z.string(),
              kzg_proof: z.string(),
            }),
          ),
        }),
      )
      // A block can carry blobs from other transactions.
      const match = sidecars.find((item) => {
        const hash = commitmentToVersionedHash({
          commitment: fixedHex(item.kzg_commitment, 48),
        })
        return hash === tx.blobVersionedHashes[0]
      })
      assert(match, 'consensus client did not return the transaction blob')
      retrieval = {
        slot: String(slot),
        ...verifySidecar(match, tx.blobVersionedHashes[0]!),
      }
    }
    transactions.push({
      hash,
      type: tx.type,
      blockHash: block.hash,
      blockNumber: receipt.blockNumber,
      receiptStatus: receipt.status,
      input: tx.input,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
      blobGasUsed: receipt.blobGasUsed,
      blobGasPrice: receipt.blobGasPrice,
      retrieval,
    })
  }
  for (const tx of transactions)
    assert.equal(
      (await rpc.getBlock({ blockNumber: tx.blockNumber })).hash,
      tx.blockHash,
    )
  const evidence = {
    scope: 'local transport inclusion and independent byte retrieval',
    rpcMethodsVerified: [
      'eth_chainId',
      'eth_sendRawTransaction',
      'eth_getTransactionReceipt',
      'eth_getTransactionByHash',
      'eth_getBlockByNumber',
      'eth_getBlockByHash',
    ],
    ticket: 'BB-001',
    observedAt: new Date().toISOString(),
    inputsSha256: Object.fromEntries(
      [
        'devnet.yaml',
        'pnpm-lock.yaml',
        'qualify.mts',
        'probe.mts',
        'prepare-devnet.mts',
        'run.sh',
      ].map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(new URL(name, import.meta.url)))
          .digest('hex'),
      ]),
    ),
    chainId: String(chainId),
    genesisHash: genesis.hash,
    consensusGenesis: clGenesis,
    activeFork: 'electra',
    forkSchedule: Object.fromEntries(
      Object.entries(spec).filter(([name]) => name.endsWith('_FORK_EPOCH')),
    ),
    executionClient: await rpc.request({ method: 'web3_clientVersion' }),
    consensusClient: version.data.version,
    node: process.version,
    architecture: process.arch,
    viem: require('viem/package.json').version,
    kzg: require('c-kzg/package.json').version,
    setupSha256,
    wrapper: 'EIP-4844 v0',
    retrievalPath: '/eth/v1/beacon/blob_sidecars/{slot}',
    transactions,
  }
  console.log(
    JSON.stringify(
      evidence,
      (_, value) => (typeof value === 'bigint' ? String(value) : value),
      2,
    ),
  )
}

run().catch((error) => {
  // RPC exceptions may include the full signed transaction and transport details.
  console.error(
    'M0 probe failed:',
    error instanceof Error ? error.name : 'unknown error',
    error instanceof Error && 'shortMessage' in error
      ? String(error.shortMessage)
          .split('\n')[0]
          ?.slice(0, 180)
          .replace(/0x[0-9a-f]{64,}/gi, '[hex]')
      : '',
    error instanceof Error
      ? error.stack
          ?.split('\n')
          .find((line) => line.includes('qualify.mts:'))
          ?.trim()
          .split('file:')
          .pop()
      : '',
  )
  process.exitCode = 1
})
