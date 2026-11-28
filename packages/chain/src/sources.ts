import { http, keccak256, numberToHex } from 'viem'
import { z } from 'zod'
import { address, bytes32, uint64, uint256 } from '@blobbus/protocol'
import {
  parseExactJson,
  sha256Hex,
  type ApplicationManifest,
} from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import type { CallRpc } from './estimate.js'
const hash = z.string().transform(bytes32)
const deploymentSchema = z.object({
  chainId: z.string().transform(uint256),
  genesisHash: hash,
  registryAddress: z.string().transform((v) => address(v.toLowerCase())),
  firstScanBlock: z.string().transform(uint64),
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
async function boundedBody(response: Response) {
  if (!response.body) throw new Error('SOURCE_RESPONSE_EMPTY')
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
        throw new Error('SOURCE_RESPONSE_TOO_LARGE')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}
async function beaconJson(url: string, path: string) {
  const response = await fetch(url.replace(/\/$/, '') + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok || !response.body) throw new Error('CONSENSUS_UNAVAILABLE')
  return JSON.parse((await boundedBody(response)).toString('utf8')) as unknown
}
async function consensusBlock(url: string) {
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
    .parse(await beaconJson(url, '/eth/v2/beacon/blocks/head'))
}
export function pinnedDeployment(
  manifest: ApplicationManifest,
  env: (name: string) => string,
) {
  const raw = readBounded(env('BB_DEPLOYMENT_MANIFEST_FILE'), 131072)
  if (sha256Hex(raw) !== env('BB_DEPLOYMENT_MANIFEST_SHA256'))
    throw new Error('MANIFEST_DIGEST_MISMATCH')
  const deployment = deploymentSchema.parse(parseExactJson(raw, 131072))
  if (
    deployment.firstScanBlock !== deployment.deploymentBlockNumber ||
    BigInt(deployment.chainId) !== manifest.domain.chainId ||
    deployment.registryAddress !== manifest.domain.verifyingContract
  )
    throw new Error('DOMAIN_MISMATCH')
  return deployment
}

export function qualifiedSources(
  manifest: ApplicationManifest,
  env: (name: string) => string,
) {
  const deployment = pinnedDeployment(manifest, env)
  const transport = http(endpoint(env('BB_EL_URL_FILE')), {
    retryCount: 0,
    timeout: 10000,
    fetchOptions: { redirect: 'error' },
    async fetchFn(input, options) {
      const response = await fetch(input, options)
      const bytes = await boundedBody(response)
      return new Response(bytes, {
        status: response.status,
        headers: response.headers,
      })
    },
  })({})
  const rpc: CallRpc = (method, params) => transport.request({ method, params })
  const beacon = endpoint(env('BB_CL_URL_FILE'))
  const sourceId = z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,96}$/)
    .parse(env('BB_RPC_SOURCE_ID'))
  return {
    genesisHash: deployment.genesisHash,
    firstScanBlock: deployment.firstScanBlock,
    beacon: (path: string) => beaconJson(beacon, path),
    rpc,
    sourceId,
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
