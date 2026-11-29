import { createHash } from 'node:crypto'
import { initializeKzg } from './kzg.js'
import {
  bytesToHex,
  encodeFunctionData,
  keccak256,
  parseAbi,
  type Hex,
} from 'viem'
import {
  address,
  bytes32,
  encodeBatch,
  packBlob,
  type BatchContext,
  type VerifiedRecord,
} from '@blobbus/protocol'

export const publicationAbi = parseAbi([
  'function publishBlob(bytes32 appId,uint16 codecVersion,uint32 byteLength,uint32 messageCount,uint8 blobIndex) returns (bytes32)',
  'function publishCalldata(bytes32 appId,uint16 codecVersion,uint32 messageCount,bytes batchBytes) returns (bytes32)',
])
const verifiedBatches = new WeakSet<object>()
const boundSidecars = new WeakMap<object, string>()

export function registryBatch(
  context: BatchContext,
  records: readonly VerifiedRecord[],
) {
  const bytes = encodeBatch(context, records)
  const data: Hex = `0x${Buffer.from(bytes).toString('hex')}`
  const appId = bytes32(context.appId)
  const batch = Object.freeze({
    chainId: context.chainId,
    registry: address(context.registry.toLowerCase()),
    appId,
    bytes: data,
    hash: bytes32(keccak256(bytes)),
    byteLength: bytes.length,
    messageCount: records.length,
    eventIds: Object.freeze(records.map((record) => record.eventId)),
    calldata: encodeFunctionData({
      abi: publicationAbi,
      functionName: 'publishCalldata',
      args: [appId, 1, records.length, data],
    }),
    blobCalldata: encodeFunctionData({
      abi: publicationAbi,
      functionName: 'publishBlob',
      args: [appId, 1, bytes.length, records.length, 0],
    }),
  })
  verifiedBatches.add(batch)
  return batch
}
export type RegistryBatch = ReturnType<typeof registryBatch>

function commitBlob(blob: Uint8Array) {
  if (blob.length !== 131072) throw new Error('INVALID_KZG_LENGTH')
  const commitment = initializeKzg().blobToKzgCommitment(blob)
  const hash = createHash('sha256').update(commitment).digest()
  hash[0] = 1
  return { blob, commitment, versionedHash: bytes32(bytesToHex(hash)) }
}

function proveBlob({
  blob,
  commitment,
  versionedHash,
}: ReturnType<typeof commitBlob>) {
  const kzg = initializeKzg()
  const proof = kzg.computeBlobKzgProof(blob, commitment)
  if (!kzg.verifyBlobKzgProof(blob, commitment, proof))
    throw new Error('INVALID_LOCAL_KZG_PROOF')
  const sidecar = Object.freeze({
    blob: bytesToHex(blob),
    commitment: bytesToHex(commitment),
    proof: bytesToHex(proof),
  })
  return Object.freeze({ versionedHash, sidecar })
}

// Rebuild independently from the caller's durable blob bytes.
export function electraBlobMaterial(blob: Uint8Array) {
  return proveBlob(commitBlob(blob))
}

// Keep packed bytes private and scoped to this immutable, locally verified batch.
const commitments = new WeakMap<RegistryBatch, ReturnType<typeof commitBlob>>()
function committedBatch(batch: RegistryBatch, activeFork: string) {
  if (!verifiedBatches.has(batch)) throw new Error('UNVERIFIED_BATCH')
  if (activeFork !== 'electra') throw new Error('UNSUPPORTED_BLOB_FORK')
  let entry = commitments.get(batch)
  if (!entry) {
    entry = commitBlob(packBlob(Buffer.from(batch.bytes.slice(2), 'hex')))
    commitments.set(batch, entry)
  }
  return entry
}

// The immutable nonce intent stores the same versioned hash used for simulation.
export function electraVersionedHash(batch: RegistryBatch) {
  return committedBatch(batch, 'electra').versionedHash
}

export function createElectraSidecar(batch: RegistryBatch, activeFork: string) {
  const material = proveBlob(committedBatch(batch, activeFork))
  boundSidecars.set(material, batch.hash)
  return material
}
export type ElectraSidecar = ReturnType<typeof createElectraSidecar>

// Both eth_estimateGas and the signer consume these exact intent fields.
// EIP-4844 simulation requires the versioned hash for BLOBHASH(0).
export function registryCall(
  batch: RegistryBatch,
  transport: 'CALLDATA' | 'BLOB',
  material?: ElectraSidecar,
) {
  if (!verifiedBatches.has(batch)) throw new Error('UNVERIFIED_BATCH')
  const common = { to: batch.registry, value: 0n, chainId: batch.chainId }
  if (transport === 'CALLDATA')
    return Object.freeze({
      ...common,
      type: 'eip1559' as const,
      data: batch.calldata,
    })
  if (!material) throw new Error('MISSING_BLOB_MATERIAL')
  if (boundSidecars.get(material) !== batch.hash)
    throw new Error('SIDECAR_BATCH_MISMATCH')
  return blobCall(batch, material.versionedHash)
}

function blobCall(batch: RegistryBatch, versionedHash: Hex) {
  return Object.freeze({
    to: batch.registry,
    value: 0n,
    chainId: batch.chainId,
    type: 'eip4844' as const,
    data: batch.blobCalldata,
    blobVersionedHashes: [versionedHash] as [Hex],
  })
}

// Gas simulation uses BLOBHASH(0). Signing requires the verified network wrapper.
export function estimateElectraCall(
  batch: RegistryBatch,
  transport: 'CALLDATA' | 'BLOB',
  material?: ElectraSidecar,
) {
  if (material || transport === 'CALLDATA')
    return registryCall(batch, transport, material)
  return blobCall(batch, electraVersionedHash(batch))
}

export function verifyElectraBlob(
  blob: Uint8Array,
  commitment: Uint8Array,
  proof: Uint8Array,
  expectedHash: string,
) {
  if (blob.length !== 131072 || commitment.length !== 48 || proof.length !== 48)
    throw new Error('INVALID_KZG_LENGTH')
  const digest = createHash('sha256').update(commitment).digest()
  digest[0] = 1
  if (bytesToHex(digest) !== expectedHash)
    throw new Error('VERSIONED_HASH_MISMATCH')
  const kzg = initializeKzg()
  if (!kzg.verifyBlobKzgProof(blob, commitment, proof))
    throw new Error('INVALID_BLOB_PROOF')
}
