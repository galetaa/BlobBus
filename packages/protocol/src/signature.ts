import type { Hex } from 'viem'

const curveOrder =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

// Both recovery implementations apply the BB-1 scalar and encoding rules.
export function canonicalRecoveryBit(signature: Hex): 0 | 1 | undefined {
  if (!/^0x[0-9a-f]{128}(1b|1c)$/.test(signature)) return undefined
  const r = BigInt(signature.slice(0, 66))
  const s = BigInt('0x' + signature.slice(66, 130))
  if (r === 0n || r >= curveOrder || s === 0n || s > curveOrder / 2n)
    return undefined
  return signature.endsWith('1b') ? 0 : 1
}
