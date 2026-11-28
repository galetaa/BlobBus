import type { Pool } from 'pg'
import { z } from 'zod'
import { uint64, bytes32, address } from '@blobbus/protocol'
import { dbBytes } from '@blobbus/db/transaction'

const boundedFilter = <T extends z.ZodType<string>>(item: T) =>
  z
    .array(item)
    .min(1)
    .max(100)
    .refine((items) => new Set(items).size === items.length)
    .optional()
export const subscriptionSchema = z.strictObject({
  name: z.string().refine((v) => [...v].length >= 1 && [...v].length <= 120),
  appId: z.string().transform(bytes32),
  streamIds: boundedFilter(z.string().transform(bytes32)),
  producers: boundedFilter(z.string().transform(address)),
  producerEpochs: boundedFilter(z.string().transform(uint64)),
  start: z.strictObject({ mode: z.literal('earliest') }),
})
export async function createSubscription(
  db: Pool,
  context: string,
  input: unknown,
) {
  const spec = subscriptionSchema.parse(input)
  const {
    rows: [row],
  } = await db.query(
    `INSERT INTO reader.subscriptions(context_id,name,stream_ids,producers,producer_epochs)
     SELECT id,$2,$3,$4,$5 FROM reader.contexts WHERE id=$1 AND app_id=$6 RETURNING id`,
    [
      context,
      spec.name,
      spec.streamIds?.map(dbBytes) ?? null,
      spec.producers?.map(dbBytes) ?? null,
      spec.producerEpochs ?? null,
      dbBytes(spec.appId),
    ],
  )
  if (!row) throw new Error('SUBSCRIPTION_CONTEXT_MISMATCH')
  return String(row.id)
}
