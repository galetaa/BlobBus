import { z } from 'zod'
import { transaction } from '../dist/database.js'
import { browserOrigin } from '@blobbus/config/gateway'
import { readJson } from '@blobbus/sdk/transport'

const receipt = z.strictObject({
  receiptId: z.uuid(),
  eventId: z.string().regex(/^0x[a-f0-9]{64}$/),
})

// The application supplies the sink's qualified contract. An HTTP response cannot enable retries.
export async function dispatchEffect(db, key, sink) {
  const { origin, deduplicates } = z
    .strictObject({ origin: z.string(), deduplicates: z.boolean() })
    .parse(sink)
  const target = browserOrigin(origin, true).origin
  const item = transaction(db, () => {
    const row = db
      .prepare('SELECT * FROM effect_outbox WHERE command_key=?')
      .get(key)
    if (!row) throw new Error('EFFECT_NOT_FOUND')
    if (
      row.sink_origin !== null &&
      (row.sink_origin !== target ||
        row.sink_deduplicates !== Number(deduplicates))
    )
      throw new Error('SINK_PROFILE_MISMATCH')
    if (row.state === 'CONFIRMED' || (row.state === 'UNKNOWN' && !deduplicates))
      return row
    // Commit the ambiguous state before the first byte can leave the process.
    db.prepare(
      "UPDATE effect_outbox SET state='UNKNOWN',attempts=attempts+1,sink_origin=?,sink_deduplicates=? WHERE command_key=?",
    ).run(target, Number(deduplicates), key)
    return { ...row, state: 'SEND' }
  })
  if (item.state === 'CONFIRMED')
    return { state: 'CONFIRMED', receiptId: item.receipt_id }
  if (item.state === 'UNKNOWN') return { state: 'UNKNOWN' }
  let stored
  try {
    const res = await globalThis.fetch(target + '/effects', {
      method: 'POST',
      body: item.body,
      redirect: 'error',
      signal: globalThis.AbortSignal.timeout(3000),
      headers: {
        'content-type': 'application/json',
        ...(deduplicates ? { 'idempotency-key': key } : {}),
      },
    })
    if (!res.ok) {
      await res.body?.cancel()
      return { state: 'UNKNOWN' }
    }
    stored = receipt.parse(await readJson(res, 2048))
    if (stored.eventId !== JSON.parse(item.body).eventId)
      return { state: 'UNKNOWN' }
  } catch {
    return { state: 'UNKNOWN' }
  }
  return transaction(db, () => {
    db.prepare(
      "UPDATE effect_outbox SET state='CONFIRMED',receipt_id=? WHERE command_key=? AND state='UNKNOWN'",
    ).run(stored.receiptId, key)
    const final = db
      .prepare('SELECT receipt_id FROM effect_outbox WHERE command_key=?')
      .get(key)
    if (final.receipt_id !== stored.receiptId)
      throw new Error('SINK_RECEIPT_MISMATCH')
    return { state: 'CONFIRMED', receiptId: stored.receiptId }
  })
}
