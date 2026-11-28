import type { Pool, PoolClient } from 'pg'
export const dbBytes = (hex: string) => Buffer.from(hex.slice(2), 'hex')
export const dbHex = (bytes: Buffer) =>
  ('0x' + bytes.toString('hex')) as `0x${string}`
export async function inTransaction<T>(
  db: Pool,
  work: (c: PoolClient) => Promise<T>,
) {
  const c = await db.connect()
  let discard = false,
    committing = false
  try {
    await c.query('BEGIN')
    const result = await work(c)
    committing = true
    await c.query('COMMIT')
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
