import {
  decodeFunctionData,
  encodeFunctionData,
  hexToBytes,
  keccak256,
} from 'viem'
import { z } from 'zod'
import { publicationAbi, verifyElectraBlob, type CallRpc } from '@blobbus/chain'
import {
  decodeCanonicalBatch,
  unpackBlob,
  verifyRecord,
  type RawRecord,
  type RecordResult,
} from '@blobbus/protocol'
import { sha256Hex, type ApplicationManifest } from '@blobbus/config'
import {
  ArchiveError,
  type BlobArchive,
  type QuarantineMaterial,
} from '@blobbus/archive'
import { addr, hash, header, hexData, quantity } from './wire.js'
export type Beacon = (path: string) => Promise<unknown>
export interface Publication {
  id: string
  transport: 'BLOB' | 'CALLDATA'
  actor: string
  txHash: string
  txIndex: bigint
  blockHash: string
  blockNumber: bigint
  advertised: unknown
}
export class RetrievalFailure extends Error {
  readonly #material: QuarantineMaterial | undefined
  get material() {
    return this.#material
  }

  constructor(
    readonly code: string,
    readonly availability: 'UNAVAILABLE' | 'CORRUPT' = 'UNAVAILABLE',
    readonly observedSha256?: string,
    material?: QuarantineMaterial,
  ) {
    super(code)
    this.#material = material
  }
}
const advertised = z.object({
  appId: hash,
  codecVersion: z.number().int(),
  byteLength: z.number().int().positive(),
  messageCount: z.number().int().positive(),
  blobIndex: z.number().optional(),
  versionedHash: hash.optional(),
  batchHash: hash.optional(),
})
const tx = z.object({
  hash,
  from: addr,
  to: addr,
  input: hexData(262144),
  blockHash: hash,
  blockNumber: quantity,
  transactionIndex: quantity,
  blobVersionedHashes: z.array(hash).max(64).optional(),
})
const block = header.extend({
  transactions: z.array(
    z.object({ hash, blobVersionedHashes: z.array(hash).max(64).optional() }),
  ),
})
const hex48 = z
  .string()
  .regex(/^0x[0-9a-f]{96}$/)
  .transform((v) => v as `0x${string}`)
const dec = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .transform(BigInt)
const beaconBlock = z.object({
  version: z.literal('electra'),
  data: z.object({
    message: z.object({
      slot: dec,
      body: z.object({
        execution_payload: z.object({ block_hash: hash }),
        blob_kzg_commitments: z.array(hex48).max(64),
      }),
    }),
  }),
})
export interface RetrievedBatch {
  availability: 'AVAILABLE'
  structure: 'STRUCTURE_INVALID' | 'VALID' | 'PARTIALLY_VALID'
  bytes: Uint8Array | null
  blob: Uint8Array | null
  proof: Record<string, string>
  records: { raw: RawRecord; result: RecordResult }[]
}
export async function boundTransaction(
  pub: Omit<Publication, 'transport'>,
  manifest: ApplicationManifest,
  rpc: CallRpc,
) {
  const rawTx = await rpc('eth_getTransactionByHash', [pub.txHash])
  if (!rawTx) throw new RetrievalFailure('TRANSACTION_UNAVAILABLE')
  const t = tx.parse(rawTx)
  if (
    t.hash !== pub.txHash ||
    t.blockHash !== pub.blockHash ||
    t.transactionIndex !== pub.txIndex ||
    t.blockNumber !== pub.blockNumber ||
    t.to !== manifest.domain.verifyingContract ||
    t.from !== pub.actor
  )
    throw new RetrievalFailure('TX_BINDING_MISMATCH', 'CORRUPT')
  return t
}
async function electraSidecar(
  beacon: Beacon,
  timestamp: bigint,
  blockHash: string,
  index: number,
  expectedHash: string,
) {
  const [g, s] = await Promise.all([
    beacon('/eth/v1/beacon/genesis'),
    beacon('/eth/v1/config/spec'),
  ])
  const genesis = z.object({ data: z.object({ genesis_time: dec }) }).parse(g)
    .data.genesis_time
  const seconds = z
    .object({ data: z.object({ SECONDS_PER_SLOT: dec }) })
    .parse(s).data.SECONDS_PER_SLOT
  if (
    seconds <= 0n ||
    timestamp < genesis ||
    (timestamp - genesis) % seconds !== 0n
  )
    throw new RetrievalFailure('SLOT_BINDING_MISMATCH', 'CORRUPT')
  const slot = (timestamp - genesis) / seconds
  const b = beaconBlock.parse(await beacon('/eth/v2/beacon/blocks/' + slot))
  if (
    b.data.message.slot !== slot ||
    b.data.message.body.execution_payload.block_hash !== blockHash
  )
    throw new RetrievalFailure('BEACON_BRANCH_UNAVAILABLE')
  const commitment = b.data.message.body.blob_kzg_commitments[index]
  const { data } = z
    .object({
      data: z
        .array(
          z.object({
            index: dec,
            blob: hexData(131072),
            kzg_commitment: hex48,
            kzg_proof: hex48,
          }),
        )
        .max(64),
    })
    .parse(
      await beacon(
        '/eth/v1/beacon/blob_sidecars/' + slot + '?indices=' + index,
      ),
    )
  const sidecar = data.find((s) => s.index === BigInt(index))
  if (!sidecar) throw new RetrievalFailure('SIDECAR_UNAVAILABLE')
  const blob = hexToBytes(sidecar.blob)
  const material: QuarantineMaterial = {
    kind: 'BLOB',
    bytes: blob,
    commitment: sidecar.kzg_commitment,
    proof: sidecar.kzg_proof,
    ...(commitment ? { beaconCommitment: commitment } : {}),
  }
  if (sidecar.kzg_commitment !== commitment)
    throw new RetrievalFailure(
      'COMMITMENT_MISMATCH',
      'CORRUPT',
      sha256Hex(blob),
      material,
    )
  try {
    verifyElectraBlob(
      blob,
      hexToBytes(commitment),
      hexToBytes(sidecar.kzg_proof),
      expectedHash,
    )
  } catch {
    throw new RetrievalFailure(
      'INVALID_BLOB_PROOF',
      'CORRUPT',
      sha256Hex(blob),
      material,
    )
  }
  return {
    blob,
    proof: {
      slot: String(slot),
      blockBlobIndex: String(index),
      commitment,
      proof: sidecar.kzg_proof,
      versionedHash: expectedHash,
    },
  }
}
export type BlobSource =
  | { name: 'network' }
  | {
      name: 'archive/s3' | 'archive/secondary'
      client: Pick<BlobArchive, 'getBlob'>
    }
export interface SourceObservation {
  source: BlobSource['name']
  outcome: 'UNAVAILABLE' | 'CORRUPT' | 'AVAILABLE'
  reason: string | null
  sha256: string | null
  material?: QuarantineMaterial
}
async function readBlob(
  sources: readonly BlobSource[],
  expectedHash: string,
  network: () => ReturnType<typeof electraSidecar>,
  observations: SourceObservation[],
) {
  let unavailable: RetrievalFailure | undefined,
    corrupt: RetrievalFailure | undefined
  for (const source of sources) {
    try {
      let blob: Uint8Array, proof: Record<string, string>
      if (source.name === 'network') {
        const result = await network()
        blob = result.blob
        proof = result.proof
      } else {
        const stored = await source.client.getBlob(expectedHash)
        blob = stored.bytes
        proof = {
          source: 'archive',
          archiveSource: source.name,
          versionedHash: expectedHash,
          commitment: stored.manifest.commitment,
          proof: stored.manifest.proof,
          sha256: stored.manifest.sha256,
        }
      }
      observations.push({
        source: source.name,
        outcome: 'AVAILABLE',
        reason: null,
        sha256: sha256Hex(blob),
      })
      return { blob, proof }
    } catch (e) {
      const failed =
        e instanceof RetrievalFailure
          ? e
          : e instanceof ArchiveError
            ? new RetrievalFailure(
                e.code,
                e.code === 'ARCHIVE_CORRUPT' ? 'CORRUPT' : 'UNAVAILABLE',
                e.observedSha256,
                e.material,
              )
            : new RetrievalFailure(
                source.name === 'network'
                  ? 'CONSENSUS_UNAVAILABLE'
                  : 'ARCHIVE_UNAVAILABLE',
              )
      observations.push({
        source: source.name,
        outcome: failed.availability,
        reason: failed.code,
        sha256: failed.observedSha256 ?? null,
        ...(failed.material ? { material: failed.material } : {}),
      })
      if (failed.availability === 'CORRUPT') corrupt = failed
      else unavailable = failed
    }
  }
  throw corrupt ?? unavailable ?? new RetrievalFailure('NO_RETRIEVAL_SOURCES')
}
export async function retrievePublication(
  pub: Publication,
  manifest: ApplicationManifest,
  rpc: CallRpc,
  beacon: Beacon,
  sources: readonly BlobSource[] = [{ name: 'network' }],
  observations: SourceObservation[] = [],
): Promise<RetrievedBatch> {
  const meta = advertised.parse(pub.advertised)
  if (meta.appId !== manifest.appId)
    throw new RetrievalFailure('TX_BINDING_MISMATCH', 'CORRUPT')
  const t = await boundTransaction(pub, manifest, rpc)
  const proof: Record<string, string> = {
    blockHash: pub.blockHash,
    txHash: t.hash,
  }
  let bytes: Uint8Array | null = null,
    blob: Uint8Array | null = null
  const invalid = (): RetrievedBatch => ({
    availability: 'AVAILABLE',
    structure: 'STRUCTURE_INVALID',
    bytes,
    blob,
    proof,
    records: [],
  })
  let call: ReturnType<typeof decodeFunctionData<typeof publicationAbi>>
  try {
    call = decodeFunctionData({ abi: publicationAbi, data: t.input })
    if (encodeFunctionData({ abi: publicationAbi, ...call }) !== t.input)
      return invalid()
  } catch {
    return invalid()
  }
  if (
    call.args[0] !== meta.appId ||
    call.args[1] !== 1 ||
    meta.codecVersion !== 1
  )
    return invalid()
  if (pub.transport === 'CALLDATA') {
    if (call.functionName !== 'publishCalldata') return invalid()
    bytes = hexToBytes(call.args[3])
    if (keccak256(bytes) !== meta.batchHash)
      throw new RetrievalFailure(
        'BATCH_HASH_MISMATCH',
        'CORRUPT',
        sha256Hex(bytes),
        { kind: 'CALLDATA', bytes },
      )
    if (call.args[2] !== meta.messageCount || bytes.length !== meta.byteLength)
      return invalid()
  } else {
    if (
      call.functionName !== 'publishBlob' ||
      call.args[2] !== meta.byteLength ||
      call.args[3] !== meta.messageCount ||
      call.args[4] !== 0 ||
      meta.blobIndex !== 0 ||
      !meta.versionedHash ||
      t.blobVersionedHashes?.length !== 1 ||
      t.blobVersionedHashes[0] !== meta.versionedHash
    )
      return invalid()
    const full = block.parse(
      await rpc('eth_getBlockByHash', [pub.blockHash, true]),
    )
    if (
      full.hash !== pub.blockHash ||
      full.number !== pub.blockNumber ||
      pub.txIndex >= BigInt(full.transactions.length) ||
      full.transactions[Number(pub.txIndex)]?.hash !== t.hash ||
      full.transactions[Number(pub.txIndex)]?.blobVersionedHashes?.[0] !==
        meta.versionedHash
    )
      throw new RetrievalFailure('BLOCK_BINDING_MISMATCH', 'CORRUPT')
    const index = full.transactions
      .slice(0, Number(pub.txIndex))
      .reduce((n, other) => n + (other.blobVersionedHashes?.length ?? 0), 0)
    const expectedHash = meta.versionedHash
    const recovered = await readBlob(
      sources,
      expectedHash,
      () =>
        electraSidecar(
          beacon,
          full.timestamp,
          pub.blockHash,
          index,
          expectedHash,
        ),
      observations,
    )
    blob = recovered.blob
    Object.assign(proof, recovered.proof)
    try {
      bytes = unpackBlob(blob)
    } catch {
      return invalid()
    }
  }
  const context = {
    chainId: manifest.domain.chainId,
    registry: manifest.domain.verifyingContract,
    appId: manifest.appId,
  }
  let decoded
  try {
    decoded = decodeCanonicalBatch(bytes, {
      ...context,
      messageCount: meta.messageCount,
      byteLength: meta.byteLength,
    })
  } catch {
    return invalid()
  }
  const records = []
  for (const raw of decoded.records)
    records.push({
      raw,
      result: await verifyRecord(context, raw, manifest.policy),
    })
  return {
    availability: 'AVAILABLE',
    structure: records.every((r) => r.result.valid)
      ? 'VALID'
      : 'PARTIALLY_VALID',
    records,
    bytes,
    blob,
    proof,
  }
}
