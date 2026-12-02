import type { Pool, PoolClient } from 'pg'
import { inTransaction } from '@blobbus/db/transaction'

export interface DiscoveryCounts {
  scannedRows: number
  candidateEvents: number
}
export type DiscoveryObserver = (counts: Readonly<DiscoveryCounts>) => void
interface Reading { oid: number; reads: string; enabled: string }

// A failed optional probe must not poison the selection transaction. Catalog
// lookups and the statistics reads themselves do not inspect publisher rows.
async function reading(client: PoolClient, oids?: readonly number[]) {
  await client.query('SAVEPOINT bb_discovery_observation')
  try {
    const result = oids
      ? await client.query<Reading>(
        `SELECT id AS oid,pg_stat_get_xact_tuples_returned(id)::text AS reads,
                current_setting('track_counts') AS enabled
         FROM unnest($1::oid[]) WITH ORDINALITY rel(id,ordinal) ORDER BY ordinal`, [oids])
      : await client.query<Reading>(
        `SELECT c.oid,pg_stat_get_xact_tuples_returned(c.oid)::text AS reads,
                current_setting('track_counts') AS enabled
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='publisher' AND c.relkind IN ('r','m','i') ORDER BY c.oid`)
    await client.query('RELEASE SAVEPOINT bb_discovery_observation')
    return result.rows.length && result.rows.every((row) => row.enabled === 'on')
      ? result.rows : undefined
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT bb_discovery_observation')
    await client.query('RELEASE SAVEPOINT bb_discovery_observation')
    return undefined
  }
}

/** No observer means no statistics queries, savepoints, or catalog lookups. */
export async function discoveryTransaction<T>(
  db: Pool,
  observe: DiscoveryObserver | undefined,
  select: (client: PoolClient) => Promise<{ value: T; candidates: number }>,
): Promise<T> {
  const result = await inTransaction(db, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const before = observe ? await reading(client) : undefined
    const selected = await select(client)
    const after = before ? await reading(client, before.map((row) => row.oid)) : undefined
    let counts: DiscoveryCounts | undefined
    if (before && after && before.length === after.length) {
      let scanned = 0n
      let valid = true
      for (let i = 0; i < before.length; i++) {
        const delta = BigInt(after[i]!.reads) - BigInt(before[i]!.reads)
        if (after[i]!.oid !== before[i]!.oid || delta < 0n) valid = false
        scanned += delta
      }
      if (valid && scanned <= BigInt(Number.MAX_SAFE_INTEGER) &&
          Number.isSafeInteger(selected.candidates) && selected.candidates >= 0)
        counts = { scannedRows: Number(scanned), candidateEvents: selected.candidates }
    }
    return { value: selected.value, counts }
  })
  // Only committed snapshots are reported. A telemetry sink is observational;
  // its exception cannot change the selected plan or any reservation behavior.
  if (result.counts && observe) {
    try { observe(Object.freeze(result.counts)) } catch { /* optional telemetry */ }
  }
  return result.value
}
