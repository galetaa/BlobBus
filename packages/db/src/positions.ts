import type { PoolClient } from 'pg'
export async function recordPosition(
  c: PoolClient,
  store: 'reader' | 'publisher',
  ctx: string,
  lane: string,
  seq: string,
  id: Buffer,
  source: string,
) {
  if (store !== 'reader' && store !== 'publisher')
    throw new Error('UNKNOWN_STORE')
  const {
    rows: [position],
  } = await c.query(
    `SELECT ${store}.record_authentic_position($1,$2,$3,$4,$5) AS disputed`,
    [ctx, lane, seq, id, source],
  )
  return position.disputed as boolean
}
