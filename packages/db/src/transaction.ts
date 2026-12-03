import type { Pool, PoolClient } from 'pg'
export const dbBytes = (hex: string) => Buffer.from(hex.slice(2), 'hex')
export const dbHex = (bytes: Buffer) =>
  ('0x' + bytes.toString('hex')) as `0x${string}`
/** Synchronous, bounded observations; failures never change transaction outcomes. */
export interface TransactionObserver {
  acquired?: (seconds: number, succeeded: boolean) => void
  committed?: () => void
}
function observe(callback: (() => void) | undefined) {
  try { callback?.() } catch { /* Telemetry cannot turn a commit into a retry. */ }
}
export async function inTransaction<T>(
  db: Pool,
  work: (c: PoolClient) => Promise<T>,
  observer?: TransactionObserver,
) {
  const started = performance.now()
  let c: PoolClient
  try {
    c = await db.connect()
  } catch (error) {
    observe(() => observer?.acquired?.(Math.max(0, performance.now() - started) / 1000, false))
    throw error
  }
  observe(() => observer?.acquired?.(Math.max(0, performance.now() - started) / 1000, true))
  let discard = false,
    committing = false
  try {
    await c.query('BEGIN')
    const result = await work(c)
    committing = true
    await c.query('COMMIT')
    observe(() => observer?.committed?.())
    return result
  } catch (error) {
    try {
      await c.query('ROLLBACK')
    } catch {
      discard = true
    }
    if (committing) {
      discard = true
      throw new Error('COMMIT_OUTCOME_UNKNOWN', { cause: error })
    }
    throw error
  } finally {
    c.release(discard)
  }
}
