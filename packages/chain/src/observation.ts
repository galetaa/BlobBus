import { numberToHex, type Hex } from 'viem'
import { address, bytes32, type Bytes32, type Address } from '@blobbus/protocol'
import { finalizedBlock, type CallRpc } from './estimate.js'
import { z } from 'zod'

const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/)
  .transform((v) => BigInt(v))
const hash = z.string().transform(bytes32)
const addr = z.string().transform((s) => address(s.toLowerCase()))
const summary = z.object({ hash, number: quantity })
const blockWithTransactions = summary.extend({ transactions: z.array(hash) })
const receipt = z.object({
  transactionHash: hash,
  blockHash: hash,
  blockNumber: quantity,
  from: addr,
  to: addr,
  status: z.enum(['0x0', '0x1']),
  gasUsed: quantity,
  effectiveGasPrice: quantity,
  blobGasUsed: quantity.optional(),
  blobGasPrice: quantity.optional(),
})
const transaction = z.object({
  hash,
  from: addr,
  to: addr,
  nonce: quantity,
  blockHash: hash.nullable(),
})
export interface CanonicalReceipt {
  hash: Bytes32
  blockHash: Bytes32
  blockNumber: bigint
  success: boolean
  gasUsed: bigint
  gasPrice: bigint
  blobGasUsed: bigint
  blobGasPrice: bigint
  actualWei: bigint
  finalized: boolean
}
export async function minedAccountNonce(
  rpc: CallRpc,
  payer: Address,
  block: string = 'latest',
) {
  return quantity.parse(await rpc('eth_getTransactionCount', [payer, block]))
}
export async function accountNonces(rpc: CallRpc, payer: Address) {
  const [latest, pending] = await Promise.all(
    ['latest', 'pending'].map((tag) =>
      rpc('eth_getTransactionCount', [payer, tag]),
    ),
  )
  return { latest: quantity.parse(latest), pending: quantity.parse(pending) }
}
export interface KnownGeneration {
  id: string
  hash: Bytes32
  maxFee: bigint
  blobFee: bigint
}
export interface FamilyEvidence {
  mined: { attemptId: string; receipt: CanonicalReceipt } | null
  pending: string[]
  nonces: Awaited<ReturnType<typeof accountNonces>>
}
export async function observeFamily(
  rpc: CallRpc,
  scope: {
    chain: bigint
    registry: Address
    payer: Address
    nonce: bigint
    gasLimit: bigint
    blob: boolean
  },
  generations: KnownGeneration[],
  oldBlock?: { number: bigint; hash: Bytes32; finalized: boolean },
): Promise<FamilyEvidence> {
  if (quantity.parse(await rpc('eth_chainId', [])) !== scope.chain)
    throw new Error('DOMAIN_MISMATCH')
  const head = summary.parse(
    await rpc('eth_getBlockByNumber', ['latest', false]),
  )
  let mined: FamilyEvidence['mined'] = null
  const pending: string[] = []
  for (const gen of generations) {
    const raw = await rpc('eth_getTransactionReceipt', [gen.hash])
    if (!raw) {
      const observed = await rpc('eth_getTransactionByHash', [gen.hash])
      if (observed) {
        const tx = transaction.parse(observed)
        if (
          tx.hash !== gen.hash ||
          tx.from !== scope.payer ||
          tx.to !== scope.registry ||
          tx.nonce !== scope.nonce
        )
          throw new Error('RPC_CONTRADICTION')
        if (tx.blockHash !== null) throw new Error('RECEIPT_UNAVAILABLE')
        pending.push(gen.id)
      }
      continue
    }
    const r = receipt.parse(raw)
    if (
      r.transactionHash !== gen.hash ||
      r.from !== scope.payer ||
      r.to !== scope.registry
    )
      throw new Error('RPC_CONTRADICTION')
    const canonical = blockWithTransactions.parse(
      await rpc('eth_getBlockByNumber', [numberToHex(r.blockNumber), false]),
    )
    if (canonical.number !== r.blockNumber) throw new Error('RPC_CONTRADICTION')
    if (canonical.hash !== r.blockHash) continue
    if (
      !canonical.transactions.includes(gen.hash) ||
      mined ||
      r.gasUsed > scope.gasLimit ||
      r.effectiveGasPrice > gen.maxFee ||
      (scope.blob
        ? r.blobGasUsed !== 131072n ||
          r.blobGasPrice === undefined ||
          r.blobGasPrice > gen.blobFee
        : (r.blobGasUsed ?? 0n) !== 0n || (r.blobGasPrice ?? 0n) !== 0n)
    )
      throw new Error('RPC_CONTRADICTION')
    const finalizedRaw = await finalizedBlock(rpc)
    const tag = finalizedRaw === null ? null : summary.parse(finalizedRaw)
    const finalized = tag !== null && tag.number >= r.blockNumber
    if (tag && finalized) {
      const canonicalAnchor = summary.parse(
        await rpc('eth_getBlockByNumber', [numberToHex(tag.number), false]),
      )
      if (
        tag.hash !== canonicalAnchor.hash ||
        tag.number !== canonicalAnchor.number ||
        tag.number > head.number
      )
        throw new Error('FINALITY_SOURCE_MISMATCH')
    }
    const gas = r.blobGasUsed ?? 0n,
      price = r.blobGasPrice ?? 0n
    mined = {
      attemptId: gen.id,
      receipt: {
        hash: gen.hash,
        blockHash: r.blockHash,
        blockNumber: r.blockNumber,
        success: r.status === '0x1',
        gasUsed: r.gasUsed,
        gasPrice: r.effectiveGasPrice,
        blobGasUsed: gas,
        blobGasPrice: price,
        actualWei: r.gasUsed * r.effectiveGasPrice + gas * price,
        finalized,
      },
    }
  }
  if (oldBlock && oldBlock.hash !== mined?.receipt.blockHash) {
    const canonical = await rpc('eth_getBlockByNumber', [
      numberToHex(oldBlock.number),
      false,
    ])
    if (!canonical || summary.parse(canonical).hash === oldBlock.hash)
      throw new Error('RECEIPT_UNAVAILABLE')
    if (oldBlock.finalized) throw new Error('FINALIZED_HISTORY_CONFLICT')
  }
  const nonces = await accountNonces(rpc, scope.payer)
  if (mined && nonces.latest <= scope.nonce)
    throw new Error('RPC_CONTRADICTION')
  const stable = summary.parse(
    await rpc('eth_getBlockByNumber', ['latest', false]),
  )
  if (stable.hash !== head.hash) throw new Error('HEAD_CHANGED')
  return { mined, pending, nonces }
}
export type RawSender = (bytes: Hex) => Promise<unknown>
