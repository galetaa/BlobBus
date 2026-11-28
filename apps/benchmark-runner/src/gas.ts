import { hexToBytes, type Hex } from 'viem'

// Profile is limited to successful BB-1 Registry direct calls with an empty
// access list on Prague. Fee caps and modeled estimates are not paid gas.
export function pragueInput(input: Hex) {
  const bytes = hexToBytes(input)
  let zero = 0
  for (const value of bytes) if (value === 0) zero++
  const nonzero = bytes.length - zero
  const tokens = BigInt(zero + 4 * nonzero)
  return {
    zero,
    nonzero,
    tokens,
    intrinsic: 21000n + 4n * tokens,
    floor: 21000n + 10n * tokens,
  }
}
