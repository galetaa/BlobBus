import { z } from 'zod'
import { address, bytes32 } from '@blobbus/protocol'
export const hash = z.string().transform(bytes32)
export const addr = z.string().transform((v) => address(v.toLowerCase()))
export const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/)
  .transform((v) => BigInt(v))
export const hexData = (max: number) =>
  z
    .string()
    .max(2 + 2 * max)
    .regex(/^0x(?:[0-9a-f]{2})*$/)
    .transform((v) => v as `0x${string}`)
export const header = z.object({
  hash,
  number: quantity,
  parentHash: hash,
  timestamp: quantity,
})
export const logSchema = z.object({
  address: addr,
  blockNumber: quantity,
  blockHash: hash,
  transactionHash: hash,
  transactionIndex: quantity,
  logIndex: quantity,
  topics: z.array(hash).min(1).max(4),
  data: hexData(1024),
  removed: z.boolean().optional(),
})
export const receiptSchema = z.object({
  transactionHash: hash,
  transactionIndex: quantity,
  blockHash: hash,
  blockNumber: quantity,
  from: addr,
  to: addr.nullable(),
  status: z.enum(['0x0', '0x1']),
  logs: z.array(z.unknown()),
})
