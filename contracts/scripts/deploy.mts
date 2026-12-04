// Isolated Electra deployment command. The key and signed bytes stay in the private run directory.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  createPublicClient,
  defineChain,
  getContractAddress,
  hashDomain,
  http,
  keccak256,
  parseAbi,
  parseTransaction,
  TransactionReceiptNotFoundError,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const bytes = z.custom<Hex>(
  (v) => typeof v === 'string' && /^0x(?:[0-9a-f]{2})+$/.test(v),
)
const artifactSchema = z.object({
  abi: z.array(z.object({ type: z.string() }).passthrough()),
  bytecode: z.object({ object: bytes }),
  deployedBytecode: z.object({
    object: bytes,
    immutableReferences: z.record(
      z.string(),
      z.array(
        z.object({
          start: z.number().int().nonnegative(),
          length: z.number().int().positive(),
        }),
      ),
    ),
  }),
  metadata: z.object({
    sources: z.record(z.string(), z.object({ keccak256: hash })),
    compiler: z.object({ version: z.string() }),
    settings: z.object({
      evmVersion: z.string(),
      optimizer: z.object({ enabled: z.boolean(), runs: z.number() }),
    }),
  }),
})
const methods = parseAbi(['function domainSeparator() view returns (bytes32)'])
const EIP712Domain = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const
function loopback(name: string) {
  const url = new URL(process.env[name] ?? '')
  assert(
    url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash,
    'Expected a local devnet endpoint',
  )
  return url.origin
}

async function run() {
  const runDir = process.env.BB_DEVNET_DIR ?? ''
  assert(
    runDir && (statSync(runDir).mode & 0o077) === 0,
    'Expected private devnet run directory',
  )
  const el = loopback('M0_EL')
  const cl = loopback('M0_CL')
  const expectedGenesis = hash.parse(process.env.BB_GENESIS_HASH)
  const chain = defineChain({
    id: 4311928,
    name: 'BlobBus Electra devnet',
    nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [el] } },
  })
  const client = createPublicClient({
    chain,
    transport: http(el, { retryCount: 0, fetchOptions: { redirect: 'error' } }),
    pollingInterval: 1000,
  })
  assert.equal(await client.getChainId(), chain.id)
  assert.equal(
    (await client.getBlock({ blockNumber: 0n })).hash,
    expectedGenesis,
  )
  const response = await fetch(cl + '/eth/v2/beacon/blocks/head', {
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  })
  assert(response.ok)
  const head = z
    .object({
      version: z.literal('electra'),
      execution_optimistic: z.literal(false),
      data: z.object({
        message: z.object({
          body: z.object({
            execution_payload: z.object({
              block_number: z.string().regex(/^[1-9][0-9]*$/),
              block_hash: hash,
            }),
          }),
        }),
      }),
    })
    .parse(await response.json())
  const payload = head.data.message.body.execution_payload
  assert.equal(
    (await client.getBlock({ blockNumber: BigInt(payload.block_number) })).hash,
    payload.block_hash,
  )
  const qualification = JSON.parse(
    readFileSync(
      new URL('../../infra/m0/electra-current.json', import.meta.url),
      'utf8',
    ),
  )
  if (await client.request({ method: 'web3_clientVersion' }) !== qualification.executionClient)
    throw new Error('UNQUALIFIED_EXECUTION_CLIENT')
  const versionResponse = await fetch(cl + '/eth/v1/node/version', {
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  })
  assert(versionResponse.ok)
  const clVersion = z
    .object({ data: z.object({ version: z.string() }) })
    .parse(await versionResponse.json())
  if (clVersion.data.version !== qualification.consensusClient)
    throw new Error('UNQUALIFIED_CONSENSUS_CLIENT')
  assert(process.argv.length === 2 || process.argv.length === 3)
  const artifactBytes = readFileSync(
    process.argv[2] ?? new URL('../out/BlobBusRegistry.sol/BlobBusRegistry.json', import.meta.url),
  )
  const artifact = artifactSchema.parse(JSON.parse(artifactBytes.toString()))
  const contractRoot = fileURLToPath(new URL('../', import.meta.url))
  const sourcePaths = [
    'src',
    'foundry.toml',
    'package.json',
    '../pnpm-lock.yaml',
  ]
  execFileSync('git', ['diff', '--quiet', 'HEAD', '--', ...sourcePaths], {
    cwd: contractRoot,
  })
  const sourceCommit = execFileSync(
    'git',
    ['log', '-1', '--format=%H', '--', ...sourcePaths],
    { cwd: contractRoot, encoding: 'utf8' },
  ).trim()
  assert(/^[0-9a-f]{40}$/.test(sourceCommit))
  for (const [path, source] of Object.entries(artifact.metadata.sources)) {
    assert(
      !path.split('/').includes('..') &&
        (path.startsWith('src/') ||
          path.startsWith('node_modules/@openzeppelin/contracts/')),
    )
    assert.equal(
      keccak256(readFileSync(join(contractRoot, path))),
      source.keccak256,
    )
  }
  const creation = artifact.bytecode.object
  const payer = privateKeyToAccount(
    bytes.parse(readFileSync(join(runDir, 'payer'), 'utf8').trim()),
  )
  const db = new DatabaseSync(join(runDir, 'registry-deploy.sqlite'))
  try {
    db.exec(`PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS deployment (
        id INTEGER PRIMARY KEY CHECK(id=1), genesis TEXT NOT NULL, payer TEXT NOT NULL,
        nonce INTEGER NOT NULL, creationHash TEXT NOT NULL, raw TEXT NOT NULL, txHash TEXT NOT NULL,
        upperWei TEXT NOT NULL
      ) STRICT`)
    const load = () => db.prepare('SELECT * FROM deployment WHERE id=1').get()
    let row = load()
    if (!row) {
      const nonce = await client.getTransactionCount({
        address: payer.address,
        blockTag: 'pending',
      })
      assert.equal(
        nonce,
        await client.getTransactionCount({
          address: payer.address,
          blockTag: 'latest',
        }),
        'Unexpected pending tx',
      )
      const gas = await client.estimateGas({
        account: payer.address,
        data: creation,
      })
      const fees = await client.estimateFeesPerGas()
      const upper = gas * fees.maxFeePerGas
      // Explicit limits for the isolated 10 ETH genesis allocation.
      assert(
        upper <= 10n ** 17n &&
          upper <= (await client.getBalance({ address: payer.address })),
        'Devnet deployment budget exceeded',
      )
      const raw = await payer.signTransaction({
        chainId: chain.id,
        type: 'eip1559',
        nonce,
        gas,
        data: creation,
        ...fees,
        value: 0n,
      })
      db.prepare(
        'INSERT INTO deployment VALUES (1,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
      ).run(
        expectedGenesis,
        payer.address,
        nonce,
        keccak256(creation),
        raw,
        keccak256(raw),
        upper.toString(),
      )
      row = load()
    }
    assert(
      row &&
        row.payer === payer.address &&
        row.genesis === expectedGenesis &&
        row.creationHash === keccak256(creation),
    )
    const raw = bytes.parse(row.raw)
    const txHash = keccak256(raw)
    assert.equal(txHash, row.txHash)
    const signed = parseTransaction(raw)
    assert.equal(signed.data, creation)
    assert.equal(signed.chainId, chain.id)
    assert.equal(signed.nonce, row.nonce)
    assert(!signed.to && !signed.value)
    const existing = await client
      .getTransactionReceipt({ hash: txHash })
      .catch((error) => {
        if (error instanceof TransactionReceiptNotFoundError) return null
        throw error
      })
    if (!existing) {
      assert(
        (await client.getTransactionCount({
          address: payer.address,
          blockTag: 'latest',
        })) <= Number(row.nonce),
        'Unknown consumed nonce',
      )
      // A repeat can encounter a transaction already in the local pool.
      const known = await client.request({
        method: 'eth_getTransactionByHash',
        params: [txHash],
      })
      if (!known)
        assert.equal(
          await client.sendRawTransaction({ serializedTransaction: raw }),
          txHash,
        )
    }
    const receipt =
      existing ??
      (await client.waitForTransactionReceipt({
        hash: txHash,
        timeout: 120000,
      }))
    assert.equal(receipt.status, 'success')
    const registry = getContractAddress({
      from: payer.address,
      nonce: BigInt(Number(row.nonce)),
    })
    assert.equal(receipt.contractAddress?.toLowerCase(), registry.toLowerCase())
    const block = await client.getBlock({ blockNumber: receipt.blockNumber })
    assert.equal(block.hash, receipt.blockHash)
    assert.equal(block.transactions[receipt.transactionIndex], txHash)
    const code = await client.getCode({
      address: registry,
      blockNumber: receipt.blockNumber,
    })
    assert(code && code.length === artifact.deployedBytecode.object.length)
    const masked = Buffer.from(code.slice(2), 'hex')
    for (const group of Object.values(
      artifact.deployedBytecode.immutableReferences,
    )) {
      for (const { start, length } of group)
        masked.fill(0, start, start + length)
    }
    assert.equal(
      '0x' + masked.toString('hex'),
      artifact.deployedBytecode.object,
    )
    const domain = {
      name: 'BlobBus',
      version: '1',
      chainId: BigInt(chain.id),
      verifyingContract: registry,
    }
    const separator = await client.readContract({
      address: registry,
      abi: methods,
      functionName: 'domainSeparator',
      blockNumber: receipt.blockNumber,
    })
    assert.equal(separator, hashDomain({ domain, types: { EIP712Domain } }))
    const sha256 = (data: Buffer | string) =>
      createHash('sha256').update(data).digest('hex')
    return {
      chainId: String(chain.id),
      chainName: chain.name,
      genesisHash: expectedGenesis,
      registryAddress: registry,
      deploymentTx: txHash,
      deploymentBlockNumber: String(receipt.blockNumber),
      firstScanBlock: String(receipt.blockNumber),
      deploymentBlockHash: receipt.blockHash,
      runtimeBytecodeHash: keccak256(code),
      creationBytecodeHash: keccak256(creation),
      abiSha256: sha256(JSON.stringify(artifact.abi)),
      artifactSha256: sha256(artifactBytes),
      compilerVersion: artifact.metadata.compiler.version,
      ...artifact.metadata.settings,
      sourceCommit,
      eip712Name: domain.name,
      eip712Version: domain.version,
      domainSeparator: separator,
      codecVersion: 1,
      magic: '0x424c4f4242555331',
      maxPayloadBytes: 8192,
      maxRecords: 256,
      maxBatchBytes: 126972,
      activeFork: head.version,
      wrapper: qualification.wrapper,
      kzgBinding: qualification.kzg,
      setupSha256: qualification.setupSha256,
      deploymentGasUsed: String(receipt.gasUsed),
      deploymentCostWei: String(receipt.gasUsed * receipt.effectiveGasPrice),
    }
  } finally {
    db.close()
  }
}
run()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((error: unknown) => {
    let reason = error instanceof Error ? error.name : 'UnknownError'
    if (error instanceof Error && /^UNQUALIFIED_(EXECUTION|CONSENSUS)_CLIENT$/.test(error.message))
      reason = error.message
    console.error('Registry deployment failed', reason)
    process.exitCode = 1
  })
