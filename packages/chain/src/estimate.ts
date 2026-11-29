import { checkpointCall } from './sign.js'
import type { SignedCheckpoint } from '@blobbus/config/checkpoint'
import { BaseError, RpcRequestError, numberToHex, type Hex } from 'viem'
import { address, bytes32, uint256, type Address } from '@blobbus/protocol'
import { priceTransports, type Funds, type GasEstimate } from './cost.js'
import {
  estimateElectraCall,
  type ElectraSidecar,
  type RegistryBatch,
} from './registry.js'
import { z } from 'zod'

const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/)
  .transform((v) => BigInt(v))
const header = z.object({
  number: quantity,
  hash: z.string().transform(bytes32),
  gasLimit: quantity,
  baseFeePerGas: quantity,
})
export type CallRpc = (method: string, params: unknown[]) => Promise<unknown>
export interface EstimationPolicy {
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
  readonly maxFeePerBlobGas: bigint
  readonly maxGasLimit: bigint
  readonly gasMarginBps: bigint
}
export async function estimateRegistryBatch(
  rpc: CallRpc,
  batch: RegistryBatch,
  material: ElectraSidecar | undefined,
  payer: Address,
  policy: EstimationPolicy,
  budget: Omit<Funds, 'balance'>,
  requiredTransport?: 'CALLDATA' | 'BLOB',
) {
  for (const value of Object.values(policy)) uint256(value.toString())
  if (
    policy.gasMarginBps < 10000n ||
    policy.maxPriorityFeePerGas > policy.maxFeePerGas
  )
    throw new RangeError('INVALID_FEE_POLICY')
  if (quantity.parse(await rpc('eth_chainId', [])) !== batch.chainId)
    throw new Error('DOMAIN_MISMATCH')
  const head = header.parse(
    await rpc('eth_getBlockByNumber', ['latest', false]),
  )
  const block = numberToHex(head.number)
  const at = { blockHash: head.hash, requireCanonical: true }
  const simulate = async (
    type: 'CALLDATA' | 'BLOB',
  ): Promise<GasEstimate | null> => {
    const call = estimateElectraCall(batch, type, material)
    const tx = {
      from: address(payer),
      to: call.to,
      value: '0x0',
      data: call.data,
      ...(call.type === 'eip4844'
        ? {
            type: '0x3',
            blobVersionedHashes: call.blobVersionedHashes,
            maxFeePerBlobGas: numberToHex(policy.maxFeePerBlobGas),
          }
        : { type: '0x2' }),
    }
    let raw: unknown
    try {
      raw = await rpc('eth_estimateGas', [tx, at])
    } catch (error) {
      const rejection =
        error instanceof BaseError
          ? error.walk((cause) => cause instanceof RpcRequestError)
          : undefined
      if (
        rejection instanceof RpcRequestError &&
        (rejection.code === 3 ||
          (rejection.code === -32000 &&
            /^(execution reverted|gas required exceeds allowance|intrinsic gas too low)(?:$|[: (])/i.test(
              rejection.details,
            )))
      )
        return null
      throw error
    }
    const gasEstimate = quantity.parse(raw)
    return {
      gasEstimate,
      gasLimit: (gasEstimate * policy.gasMarginBps + 9999n) / 10000n,
    }
  }
  const [calldata, blob, balanceRaw, historyRaw] = await Promise.all([
    simulate('CALLDATA'),
    simulate('BLOB'),
    rpc('eth_getBalance', [payer, at]),
    rpc('eth_feeHistory', ['0x1', block, []]),
  ])
  const history = z
    .object({
      oldestBlock: quantity,
      baseFeePerBlobGas: z.tuple([quantity, quantity]),
    })
    .parse(historyRaw)
  if (history.oldestBlock !== head.number)
    throw new Error('FEE_HISTORY_MISMATCH')
  if (!(await quoteIsFresh(rpc, head))) throw new Error('STALE_QUOTE')
  const quote = {
    executionPrice: head.baseFeePerGas + policy.maxPriorityFeePerGas,
    maxFeePerGas: policy.maxFeePerGas,
    blobBaseFee: history.baseFeePerBlobGas[0],
    maxFeePerBlobGas: policy.maxFeePerBlobGas,
    blobGasPerBlob: 131072n,
    networkGasCap:
      head.gasLimit < policy.maxGasLimit ? head.gasLimit : policy.maxGasLimit,
  }
  const balance = quantity.parse(balanceRaw)
  return {
    head,
    batchHash: batch.hash,
    calldata,
    blob,
    balance,
    quote,
    requiredTransport,
    prices: priceTransports(
      quote,
      { ...budget, balance },
      calldata,
      blob,
      requiredTransport,
    ),
  }
}
export async function estimateCheckpoint(
  rpc: CallRpc,
  cp: SignedCheckpoint,
  payer: Address,
  policy: EstimationPolicy,
) {
  for (const value of Object.values(policy)) uint256(value.toString())
  if (
    policy.gasMarginBps < 10000n ||
    policy.maxPriorityFeePerGas > policy.maxFeePerGas
  )
    throw new Error('INVALID_FEE_POLICY')
  const call = checkpointCall(cp)
  if (quantity.parse(await rpc('eth_chainId', [])) !== call.chainId)
    throw new Error('DOMAIN_MISMATCH')
  const head = header.parse(
    await rpc('eth_getBlockByNumber', ['latest', false]),
  )
  const at = { blockHash: head.hash, requireCanonical: true }
  const tx = {
    type: '0x2',
    from: payer,
    to: call.to,
    data: call.data,
    value: '0x0',
    maxFeePerGas: numberToHex(policy.maxFeePerGas),
    maxPriorityFeePerGas: numberToHex(policy.maxPriorityFeePerGas),
  }
  const [gasRaw, balanceRaw] = await Promise.all([
    rpc('eth_estimateGas', [tx, at]),
    rpc('eth_getBalance', [payer, at]),
  ])
  const gasLimit =
    (quantity.parse(gasRaw) * policy.gasMarginBps + 9999n) / 10000n
  if (head.baseFeePerGas + policy.maxPriorityFeePerGas > policy.maxFeePerGas)
    throw new Error('FEE_CAP')
  if (
    gasLimit <= 0n ||
    gasLimit > policy.maxGasLimit ||
    gasLimit > head.gasLimit
  )
    throw new Error('GAS_CAP')
  return {
    head,
    gasLimit,
    balance: quantity.parse(balanceRaw),
    maxFee: policy.maxFeePerGas,
    tip: policy.maxPriorityFeePerGas,
  }
}
export async function quoteIsFresh(
  rpc: CallRpc,
  source: { number: bigint; hash: Hex },
) {
  const [current, canonical] = await Promise.all([
    rpc('eth_blockNumber', []),
    rpc('eth_getBlockByNumber', [numberToHex(source.number), false]),
  ])
  const height = quantity.parse(current)
  return (
    height >= source.number &&
    height <= source.number + 2n &&
    canonical !== null &&
    header.parse(canonical).hash === source.hash
  )
}

export async function finalizedBlock(rpc: CallRpc): Promise<unknown> {
  try {
    return await rpc('eth_getBlockByNumber', ['finalized', false])
  } catch (error) {
    // Geth returns this before the first finalized checkpoint on a fresh Electra genesis.
    const response =
      error instanceof BaseError
        ? error.walk((cause) => cause instanceof RpcRequestError)
        : undefined
    if (
      response instanceof RpcRequestError &&
      response.code === -32000 &&
      response.details === 'finalized block not found'
    )
      return null
    throw error
  }
}
