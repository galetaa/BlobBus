import {
  encodeAbiParameters,
  hashTypedData,
  keccak256,
  parseAbiParameters,
  recoverAddress,
  type Hex,
} from 'viem'
import { bytes32, type Address, type Bytes32, type Domain } from './values.js'

const lane = [
  { name: 'appId', type: 'bytes32' },
  { name: 'streamId', type: 'bytes32' },
  { name: 'producer', type: 'address' },
  { name: 'producerEpoch', type: 'uint64' },
] as const

export const eventTypes = {
  Event: [
    ...lane,
    { name: 'sequence', type: 'uint64' },
    { name: 'previousEventId', type: 'bytes32' },
    { name: 'schemaId', type: 'bytes32' },
    { name: 'eventType', type: 'uint32' },
    { name: 'createdAtMs', type: 'uint64' },
    { name: 'serviceClass', type: 'uint8' },
    { name: 'payloadHash', type: 'bytes32' },
  ],
} as const

export const checkpointTypes = {
  Checkpoint: [
    ...lane,
    { name: 'lastSequence', type: 'uint64' },
    { name: 'lastEventId', type: 'bytes32' },
    { name: 'issuedAtMs', type: 'uint64' },
  ],
} as const

interface LaneFields {
  readonly appId: Bytes32
  readonly streamId: Bytes32
  readonly producer: Address
  readonly producerEpoch: bigint
}
export interface EventFields extends LaneFields {
  readonly sequence: bigint
  readonly previousEventId: Bytes32
  readonly schemaId: Bytes32
  readonly eventType: number
  readonly createdAtMs: bigint
  readonly serviceClass: number
  readonly payloadHash: Bytes32
}
export interface Checkpoint extends LaneFields {
  readonly lastSequence: bigint
  readonly lastEventId: Bytes32
  readonly issuedAtMs: bigint
}

export function hashEvent(domain: Domain, message: EventFields): Bytes32 {
  return bytes32(
    hashTypedData({ domain, types: eventTypes, primaryType: 'Event', message }),
  )
}
export function hashCheckpoint(domain: Domain, message: Checkpoint): Bytes32 {
  return bytes32(
    hashTypedData({
      domain,
      types: checkpointTypes,
      primaryType: 'Checkpoint',
      message,
    }),
  )
}
export function deriveLaneId(domain: Domain, fields: LaneFields): Bytes32 {
  return bytes32(
    keccak256(
      encodeAbiParameters(
        parseAbiParameters('uint256,address,bytes32,address,uint64,bytes32'),
        [
          domain.chainId,
          domain.verifyingContract,
          fields.appId,
          fields.producer,
          fields.producerEpoch,
          fields.streamId,
        ],
      ),
    ),
  )
}

const curveOrder =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

export async function matchesProducer(
  digest: Bytes32,
  signature: Hex,
  producer: Address,
): Promise<boolean> {
  if (!/^0x[0-9a-f]{128}(1b|1c)$/.test(signature)) return false
  const r = BigInt(signature.slice(0, 66))
  const s = BigInt('0x' + signature.slice(66, 130))
  if (r === 0n || r >= curveOrder || s === 0n || s > curveOrder / 2n)
    return false
  try {
    return (
      (await recoverAddress({ hash: digest, signature })).toLowerCase() ===
      producer
    )
  } catch {
    return false
  }
}
