import {
  bytesToHex,
  decodeAbiParameters,
  encodeAbiParameters,
  hexToBytes,
  parseAbiParameters,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'

export const BATCH_OVERHEAD_BYTES = 224
export const MAX_BATCH_BYTES = 126972
export const MAX_PAYLOAD_BYTES = 8192
export const MAX_RECORDS = 256
const MAGIC = '0x424c4f4242555331'
const abi = parseAbiParameters([
  'struct Record { address producer; bytes32 streamId; uint64 producerEpoch; uint64 sequence; bytes32 previousEventId; bytes32 schemaId; uint32 eventType; uint64 createdAtMs; uint8 serviceClass; bytes payload; bytes signature; }',
  'bytes8 magic, uint16 codec, uint256 chainId, address registry, bytes32 appId, Record[] records',
])

export interface BatchContext {
  readonly chainId: bigint
  readonly registry: Address
  readonly appId: Hex
}

export interface BatchMetadata extends BatchContext {
  readonly byteLength: number
  readonly messageCount: number
}

type DecodedTuple = ReturnType<typeof decodeAbiParameters<typeof abi>>
export type RawRecord = DecodedTuple[5][number]
export interface DecodedBatch extends BatchContext {
  readonly records: readonly RawRecord[]
}

export class BatchStructureError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'BatchStructureError'
  }
}

export function reencodeDecodedBatch(batch: DecodedBatch): Uint8Array {
  return hexToBytes(
    encodeAbiParameters(abi, [
      MAGIC,
      1,
      batch.chainId,
      batch.registry,
      batch.appId,
      batch.records,
    ]),
  )
}

export function encodedBatchSize(payloadLengths: readonly number[]): number {
  if (payloadLengths.length < 1 || payloadLengths.length > MAX_RECORDS)
    throw new RangeError('Invalid record count')
  let size = BATCH_OVERHEAD_BYTES
  for (const length of payloadLengths) {
    if (!Number.isInteger(length) || length < 0 || length > MAX_PAYLOAD_BYTES)
      throw new RangeError('Invalid payload size')
    size += 544 + Math.ceil(length / 32) * 32
  }
  return size
}

// Validate the complete dynamic offset tree before passing bytes to the ABI decoder.
// ABI array offsets are relative to its first offset word, tuple offsets to its head.
function checkLayout(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  function boundedWord(at: number): number {
    if (
      at + 32 > bytes.length ||
      bytes.subarray(at, at + 28).some((b) => b !== 0)
    ) {
      throw new BatchStructureError('ABI length or offset exceeds buffer')
    }
    const value = view.getUint32(at + 28)
    if (value > bytes.length)
      throw new BatchStructureError('ABI length or offset exceeds buffer')
    return value
  }
  if (boundedWord(160) !== 192)
    throw new BatchStructureError('Invalid record array offset')
  const count = boundedWord(192)
  if (count < 1 || count > MAX_RECORDS)
    throw new BatchStructureError('Invalid record count')
  const offsets = 224
  let next = offsets + 32 * count
  for (let index = 0; index < count; index++) {
    if (offsets + boundedWord(offsets + index * 32) !== next)
      throw new BatchStructureError('Invalid record offset')
    const start = next
    next += 11 * 32
    for (const field of [9, 10]) {
      if (start + boundedWord(start + field * 32) !== next)
        throw new BatchStructureError('Invalid bytes offset')
      next += 32 + 32 * Math.ceil(boundedWord(next) / 32)
      if (next > bytes.length) throw new BatchStructureError('Truncated bytes')
    }
  }
  if (next !== bytes.length)
    throw new BatchStructureError('Unexpected trailing bytes')
  return count
}

export function decodeCanonicalBatch(
  bytes: Uint8Array,
  expected?: BatchMetadata,
): DecodedBatch {
  if (
    bytes.length < 224 ||
    bytes.length > MAX_BATCH_BYTES ||
    bytes.length % 32 !== 0
  ) {
    throw new BatchStructureError('Invalid ABI batch length')
  }
  const count = checkLayout(bytes)
  const hex = bytesToHex(bytes)
  try {
    const [magic, version, chainId, registry, appId, records] =
      decodeAbiParameters(abi, hex)
    if (
      magic !== MAGIC ||
      version !== 1 ||
      chainId === 0n ||
      registry === zeroAddress ||
      appId === zeroHash
    ) {
      throw new BatchStructureError('Invalid batch header')
    }
    if (
      expected &&
      (expected.byteLength !== bytes.length ||
        expected.messageCount !== count ||
        expected.chainId !== chainId ||
        expected.registry.toLowerCase() !== registry.toLowerCase() ||
        expected.appId !== appId)
    ) {
      throw new BatchStructureError('Publication metadata mismatch')
    }
    const batch = { chainId, registry, appId, records }
    if (bytesToHex(reencodeDecodedBatch(batch)) !== hex)
      throw new BatchStructureError('Noncanonical ABI encoding')
    return batch
  } catch (error) {
    if (error instanceof BatchStructureError) throw error
    throw new BatchStructureError('Invalid ABI word')
  }
}
