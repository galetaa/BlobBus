import { checkpointAbi } from './publication.js'
import {
  checkpointMessage,
  type SignedCheckpoint,
} from '@blobbus/config/checkpoint'
import {
  encodeFunctionData,
  concatHex,
  keccak256,
  numberToHex,
  toRlp,
  type Hex,
} from 'viem'
import {
  bytes32,
  matchesProducer,
  uint64,
  uint256,
  type Address,
  type Bytes32,
  type Signature65,
} from '@blobbus/protocol'
import {
  registryCall,
  type RegistryBatch,
  type ElectraSidecar,
} from './registry.js'
import type { Transport } from './cost.js'

export interface SendTerms {
  readonly nonce: bigint
  readonly gasLimit: bigint
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
  readonly maxFeePerBlobGas: bigint
}
function quantity(value: bigint): Hex {
  uint256(value.toString())
  return value === 0n ? '0x' : numberToHex(value)
}
export async function signRegistryTransaction(
  batch: RegistryBatch,
  transport: Transport,
  material: ElectraSidecar | undefined,
  terms: SendTerms,
  payer: Address,
  signDigest: (digest: Bytes32) => Promise<Signature65>,
) {
  return signCall(
    registryCall(batch, transport, material),
    material,
    terms,
    payer,
    signDigest,
  )
}
export function checkpointCall(cp: SignedCheckpoint) {
  return {
    type: 'eip1559' as const,
    value: 0n,
    chainId: BigInt(cp.chainId),
    to: cp.registry,
    data: encodeFunctionData({
      abi: checkpointAbi,
      functionName: 'publishCheckpoint',
      args: [checkpointMessage(cp), cp.signature],
    }),
  }
}
export function signCheckpointTransaction(
  cp: SignedCheckpoint,
  terms: SendTerms,
  payer: Address,
  signDigest: (digest: Bytes32) => Promise<Signature65>,
) {
  return signCall(checkpointCall(cp), undefined, terms, payer, signDigest)
}
async function signCall(
  call: ReturnType<typeof registryCall>,
  material: ElectraSidecar | undefined,
  terms: SendTerms,
  payer: Address,
  signDigest: (digest: Bytes32) => Promise<Signature65>,
) {
  uint64(terms.nonce.toString())
  if (
    terms.gasLimit <= 0n ||
    terms.maxPriorityFeePerGas > terms.maxFeePerGas ||
    (call.type === 'eip1559' && terms.maxFeePerBlobGas !== 0n)
  )
    throw new RangeError('INVALID_FEE_TERMS')
  const type = call.type === 'eip1559' ? '0x02' : '0x03'
  // Keep full-width chainId and nonce through RLP encoding.
  const fields: (Hex | readonly Hex[])[] = [
    quantity(call.chainId),
    quantity(terms.nonce),
    quantity(terms.maxPriorityFeePerGas),
    quantity(terms.maxFeePerGas),
    quantity(terms.gasLimit),
    call.to,
    '0x',
    call.data,
    [],
  ]
  if (call.type === 'eip4844')
    fields.push(quantity(terms.maxFeePerBlobGas), call.blobVersionedHashes)
  const digest = bytes32(keccak256(concatHex([type, toRlp(fields)])))
  const signature = await signDigest(digest)
  if (!(await matchesProducer(digest, signature, payer)))
    throw new Error('PAYER_SIGNATURE_MISMATCH')
  const r = BigInt(signature.slice(0, 66)),
    s = BigInt('0x' + signature.slice(66, 130))
  const signed = [
    ...fields,
    quantity(BigInt(signature.slice(-2) === '1c' ? 1 : 0)),
    quantity(r),
    quantity(s),
  ]
  const rawTransaction = concatHex([type, toRlp(signed)])
  const networkBytes =
    call.type === 'eip4844' && material
      ? concatHex([
          type,
          toRlp([
            signed,
            [material.sidecar.blob],
            [material.sidecar.commitment],
            [material.sidecar.proof],
          ]),
        ])
      : rawTransaction
  return Object.freeze({
    rawTransaction,
    networkBytes,
    hash: bytes32(keccak256(rawTransaction)),
    digest,
  })
}
