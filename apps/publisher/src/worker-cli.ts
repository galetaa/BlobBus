import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { http, keccak256, numberToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import type { Pool } from 'pg'
import {
  parseExactJson,
  sha256Hex,
  type ApplicationManifest,
} from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import {
  address,
  bytes32,
  signature65,
  uint64,
  uint256,
} from '@blobbus/protocol'
import type { CallRpc } from '@blobbus/chain'
import { claimSender, renewSender, dbHex } from './sender-account.js'
import { DispatchStore } from './dispatch-store.js'
import { dispatchTick } from './dispatch-worker.js'
import { prepareReplacement } from './replacement.js'
import { reconcileFamily } from './reconciliation.js'

const u256 = z.string().transform((v) => BigInt(uint256(v)))
const feeConfig = z.strictObject({
  maxFeePerGas: u256,
  maxPriorityFeePerGas: u256,
  maxFeePerBlobGas: u256,
  maxGasLimit: u256,
  gasMarginBps: u256,
})
const hash = z.string().transform(bytes32)
const deploymentSchema = z.object({
  chainId: z.string().transform(uint256),
  genesisHash: hash,
  registryAddress: z.string().transform((v) => address(v.toLowerCase())),
  deploymentBlockNumber: z.string().transform(uint64),
  deploymentBlockHash: hash,
  runtimeBytecodeHash: hash,
  activeFork: z.literal('electra'),
  wrapper: z.literal('EIP-4844 v0'),
})
function endpoint(path: string) {
  const url = new URL(readBounded(path, 8192).toString('utf8').trim())
  if (
    url.protocol !== 'https:' &&
    !(
      url.protocol === 'http:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    )
  )
    throw new Error('INVALID_RPC_URL')
  return url.toString()
}
async function consensusBlock(url: string) {
  const response = await fetch(
    url.replace(/\/$/, '') + '/eth/v2/beacon/blocks/head',
    { redirect: 'error', signal: AbortSignal.timeout(10000) },
  )
  if (!response.ok || !response.body) throw new Error('CONSENSUS_UNAVAILABLE')
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > 16 * 1024 * 1024) {
        await reader.cancel()
        throw new Error('CONSENSUS_RESPONSE_TOO_LARGE')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  // Beacon blocks contain large transaction hex strings. Only selected payload header fields enter the gate.
  return z
    .object({
      version: z.literal('electra'),
      execution_optimistic: z.literal(false),
      data: z.object({
        message: z.object({
          body: z.object({
            execution_payload: z.object({
              block_number: z.string().transform(uint64),
              block_hash: hash,
            }),
          }),
        }),
      }),
    })
    .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}
export function configuredNetwork(
  manifest: ApplicationManifest,
  env: (name: string) => string,
) {
  const raw = readBounded(env('BB_DEPLOYMENT_MANIFEST_FILE'), 131072)
  if (sha256Hex(raw) !== env('BB_DEPLOYMENT_MANIFEST_SHA256'))
    throw new Error('MANIFEST_DIGEST_MISMATCH')
  const deployment = deploymentSchema.parse(parseExactJson(raw, 131072))
  if (
    BigInt(deployment.chainId) !== manifest.domain.chainId ||
    deployment.registryAddress !== manifest.domain.verifyingContract
  )
    throw new Error('DOMAIN_MISMATCH')
  const account = privateKeyToAccount(
    bytes32(
      readBounded(env('BB_PAYER_KEY_FILE'), 128).toString('ascii').trim(),
    ),
  )
  const fees = feeConfig.parse(
    parseExactJson(readBounded(env('BB_DISPATCH_FEES_FILE'), 8192), 8192),
  )
  const transport = http(endpoint(env('BB_EL_URL_FILE')), {
    retryCount: 0,
    timeout: 10000,
    fetchOptions: { redirect: 'error' },
  })({})
  const rpc: CallRpc = (method, params) => transport.request({ method, params })
  const beacon = endpoint(env('BB_CL_URL_FILE'))
  const sourceId = z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,96}$/)
    .parse(env('BB_RPC_SOURCE_ID'))
  return {
    payer: address(account.address.toLowerCase()),
    rpc,
    sourceId,
    fees,
    sign: async (digest: ReturnType<typeof bytes32>) =>
      signature65(await account.sign({ hash: digest })),
    async checkDeployment() {
      const cl = (await consensusBlock(beacon)).data.message.body
        .execution_payload
      const at = { blockHash: cl.block_hash, requireCanonical: true }
      const [chain, g, creation, canonical, code] = await Promise.all([
        rpc('eth_chainId', []),
        rpc('eth_getBlockByNumber', ['0x0', false]),
        rpc('eth_getBlockByNumber', [
          numberToHex(BigInt(deployment.deploymentBlockNumber)),
          false,
        ]),
        rpc('eth_getBlockByNumber', [
          numberToHex(BigInt(cl.block_number)),
          false,
        ]),
        rpc('eth_getCode', [deployment.registryAddress, at]),
      ])
      const block = z.object({ hash })
      if (
        chain !== numberToHex(manifest.domain.chainId) ||
        block.parse(g).hash !== deployment.genesisHash ||
        block.parse(creation).hash !== deployment.deploymentBlockHash ||
        block.parse(canonical).hash !== cl.block_hash ||
        typeof code !== 'string' ||
        !/^0x(?:[a-f0-9]{2})+$/.test(code) ||
        keccak256(code as `0x${string}`) !== deployment.runtimeBytecodeHash
      )
        throw new Error('DEPLOYMENT_MISMATCH')
    },
  }
}
export async function runDispatch(
  db: Pool,
  ctx: string,
  manifest: ApplicationManifest,
  digest: string,
  action: string,
  env: (name: string) => string,
) {
  const network = configuredNetwork(manifest, env),
    accountId = z.uuid().parse(env('BB_SIGNER_ACCOUNT_ID'))
  const {
    rows: [a],
  } = await db.query(
    `SELECT a.address,a.chain_id FROM publisher.signer_accounts a JOIN publisher.sender_budgets b ON b.account_id=a.id
    WHERE a.id=$1 AND b.context_id=$2`,
    [accountId, ctx],
  )
  if (
    !a ||
    dbHex(a.address) !== network.payer ||
    BigInt(a.chain_id) !== manifest.domain.chainId
  )
    throw new Error('SENDER_CONFIGURATION_MISMATCH')
  const worker = randomUUID(),
    store = new DispatchStore(db, ctx, manifest, digest)
  let stopping = false
  const stop = () => {
    stopping = true
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    do {
      const lease = await claimSender(db, accountId, worker)
      if (lease) {
        const timer = setInterval(() => {
          void renewSender(db, lease).catch(() => {
            /* All mutation paths also verify the fence. */
          })
        }, 5000)
        try {
          if (action === 'replace-fees') {
            await network.checkDeployment()
            const family = z.uuid().parse(env('BB_FAMILY_ID'))
            const observed = await reconcileFamily(
              db,
              ctx,
              lease,
              family,
              network.rpc,
            )
            if (
              observed.state !== 'SUBMITTED' ||
              !observed.attemptId ||
              !observed.revision
            )
              throw new Error('REPLACEMENT_STALE')
            const balance = z
              .string()
              .regex(/^0x[0-9a-f]+$/)
              .parse(
                await network.rpc('eth_getBalance', [network.payer, 'latest']),
              )
            const id = await prepareReplacement(
              db,
              ctx,
              lease,
              family,
              { id: observed.attemptId, revision: observed.revision },
              network.fees,
              BigInt(balance),
              BigInt(uint256(env('BB_REPLACEMENT_MAX_WEI'))),
            )
            console.log(
              JSON.stringify({
                state: 'PREPARED',
                familyId: family,
                attemptId: id,
              }),
            )
          } else
            console.log(
              JSON.stringify(await dispatchTick(store, lease, network)),
            )
        } catch (error) {
          if (action !== 'dispatch-worker') throw error
          console.error(
            error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
              ? error.message
              : 'DISPATCH_UNAVAILABLE',
          )
        } finally {
          clearInterval(timer)
          await db.query(
            'UPDATE publisher.signer_accounts SET lease_owner=NULL,lease_until=NULL WHERE id=$1 AND lease_owner=$2 AND fencing_token=$3',
            [accountId, worker, lease.token],
          )
        }
      } else if (action !== 'dispatch-worker') throw new Error('LEASE_BUSY')
      if (action === 'dispatch-worker' && !stopping) await sleep(1000)
    } while (action === 'dispatch-worker' && !stopping)
  } finally {
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
  }
}
