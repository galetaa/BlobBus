import { encodeAbiParameters, keccak256, stringToHex, type Hex } from 'viem'

type Branded<T, Tag extends string> = T & { readonly __brand: Tag }
export type Address = Branded<Hex, 'Address'>
export type Bytes32 = Branded<Hex, 'Bytes32'>
export type Signature65 = Branded<Hex, 'Signature65'>
export type Uint64String = Branded<string, 'Uint64'>
export type Uint256String = Branded<string, 'Uint256'>

function fixedHex(value: unknown, bytes: number): Hex {
  if (
    typeof value !== 'string' ||
    value.length !== 2 + 2 * bytes ||
    !/^0x[0-9a-f]+$/.test(value)
  ) {
    throw new RangeError(`Expected lowercase hex encoding of ${bytes} bytes`)
  }
  return value as Hex
}

export function address(value: unknown): Address {
  return fixedHex(value, 20) as Address
}
export function bytes32(value: unknown): Bytes32 {
  return fixedHex(value, 32) as Bytes32
}
export function signature65(value: unknown): Signature65 {
  return fixedHex(value, 65) as Signature65
}

function decimal(value: unknown, bits: 64 | 256): string {
  const maximumDigits = bits === 64 ? 20 : 78
  if (
    typeof value !== 'string' ||
    value.length > maximumDigits ||
    !/^(0|[1-9][0-9]*)$/.test(value) ||
    BigInt(value) >= 1n << BigInt(bits)
  ) {
    throw new RangeError(`Expected canonical uint${bits} decimal string`)
  }
  return value
}

export function uint64(value: unknown): Uint64String {
  return decimal(value, 64) as Uint64String
}
export function uint256(value: unknown): Uint256String {
  return decimal(value, 256) as Uint256String
}

export function domain(chainId: Uint256String, registry: Address) {
  const id = BigInt(uint256(chainId))
  const verifyingContract = address(registry)
  if (id === 0n || BigInt(verifyingContract) === 0n)
    throw new RangeError('Expected nonzero chain and Registry')
  return {
    name: 'BlobBus',
    version: '1',
    chainId: id,
    verifyingContract,
  } as const
}
export type Domain = ReturnType<typeof domain>

export function hashPayload(payload: Uint8Array): Bytes32 {
  return bytes32(keccak256(payload))
}

export function schemaIdFromExactBytes(schema: Uint8Array): Bytes32 {
  if (
    schema.at(-1) !== 10 ||
    schema.includes(13) ||
    (schema[0] === 0xef && schema[1] === 0xbb && schema[2] === 0xbf)
  ) {
    throw new RangeError(
      'Expected UTF-8 schema with LF and final LF, without BOM',
    )
  }
  new TextDecoder('utf-8', { fatal: true }).decode(schema)
  return hashPayload(schema)
}

export function deriveAppId(namespace: string): Bytes32 {
  if (
    typeof namespace !== 'string' ||
    !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(namespace)
  )
    throw new RangeError('Invalid app namespace')
  return bytes32(keccak256(stringToHex('blobbus.app.v1:' + namespace)))
}

export function deriveStreamId(appId: Bytes32, name: string): Bytes32 {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name))
    throw new RangeError('Invalid stream name')
  return bytes32(
    keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'string' }],
        [appId, name],
      ),
    ),
  )
}

export function sequenceSort(sequence: Uint64String): string {
  return uint64(sequence).padStart(20, '0')
}
