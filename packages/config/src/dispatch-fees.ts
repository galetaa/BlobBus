import { createHash } from 'node:crypto'
import { z } from 'zod'
import { uint256 } from '@blobbus/protocol'
import { parseExactJson } from './json.js'
import { readBounded } from './read-bounded.js'

const u256 = z.string().transform((v) => BigInt(uint256(v)))
const feeConfig = z
  .strictObject({
    relayCheckpoints: z.boolean().default(false),
    requiredTransport: z.enum(['CALLDATA', 'BLOB']).optional(),
    maxFeePerGas: u256,
    maxPriorityFeePerGas: u256,
    maxFeePerBlobGas: u256,
    maxGasLimit: u256,
    gasMarginBps: u256,
  })
  .refine(
    (f) => f.gasMarginBps >= 10000n && f.maxPriorityFeePerGas <= f.maxFeePerGas,
  )
export function readDispatchFees(path: string, expectedSha256?: string) {
  const bytes = readBounded(path, 8192)
  if (
    expectedSha256 &&
    createHash('sha256').update(bytes).digest('hex') !== expectedSha256
  )
    throw new Error('DISPATCH_FEE_PIN_MISMATCH')
  return feeConfig.parse(parseExactJson(bytes, 8192))
}
