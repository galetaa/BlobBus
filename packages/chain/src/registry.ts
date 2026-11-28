import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import kzg from 'c-kzg'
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
const setupDigest =
  'd39b9f2d047cc9dca2de58f264b6a09448ccd34db967881a6713eacacf0f26b7'
const verifiedBatches = new WeakSet<object>()
const boundSidecars = new WeakMap<object, string>()
let initialized = false
function initializeKzg() {
  if (initialized) return
  const path = createRequire(import.meta.url).resolve(
    'c-kzg/deps/c-kzg/trusted_setup.txt',
  )
  if (
    createHash('sha256').update(readFileSync(path)).digest('hex') !==
    setupDigest
  )
    throw new Error('KZG_SETUP_MISMATCH')
  kzg.loadTrustedSetup(0, path)
  initialized = true
}

export function registryBatch(
  context: BatchContext,
  records: readonly VerifiedRecord[],
) {
  const bytes = encodeBatch(context, records)
  const data = bytesToHex(bytes)
  const appId = bytes32(context.appId)
  const batch = Object.freeze({
    chainId: context.chainId,
    registry: address(context.registry.toLowerCase()),
    appId,
    bytes: data,
    hash: bytes32(keccak256(data)),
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

// Rebuild the KZG evidence from durable bytes. The caller binds the result to the signed intent.
export function electraBlobMaterial(blob: Uint8Array) {
  if (blob.length !== 131072) throw new Error('INVALID_KZG_LENGTH')
  initializeKzg()
  const commitment = kzg.blobToKzgCommitment(blob)
  const proof = kzg.computeBlobKzgProof(blob, commitment)
  if (!kzg.verifyBlobKzgProof(blob, commitment, proof))
    throw new Error('INVALID_LOCAL_KZG_PROOF')
  const hash = createHash('sha256').update(commitment).digest()
  hash[0] = 1
  const sidecar = Object.freeze({
    blob: bytesToHex(blob),
    commitment: bytesToHex(commitment),
    proof: bytesToHex(proof),
  })
  return Object.freeze({
    versionedHash: bytes32(bytesToHex(hash)),
    sidecar,
  })
}

export function createElectraSidecar(batch: RegistryBatch, activeFork: string) {
  if (!verifiedBatches.has(batch)) throw new Error('UNVERIFIED_BATCH')
  if (activeFork !== 'electra') throw new Error('UNSUPPORTED_BLOB_FORK')
  const material = electraBlobMaterial(
    packBlob(Buffer.from(batch.bytes.slice(2), 'hex')),
  )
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
  return Object.freeze({
    ...common,
    type: 'eip4844' as const,
    data: batch.blobCalldata,
    blobVersionedHashes: [material.versionedHash] as [Hex],
  })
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
  initializeKzg()
  if (!kzg.verifyBlobKzgProof(blob, commitment, proof))
    throw new Error('INVALID_BLOB_PROOF')
}
