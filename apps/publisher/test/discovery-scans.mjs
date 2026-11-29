// Observe the actual scheduler transaction on its own PostgreSQL backend.
// Capture OIDs once, before timing. Statistics queries touch no publisher rows.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const isolation = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'

export async function observeDiscovery(pool, schema = 'publisher') {
  assert.equal(
    (await pool.query('SHOW track_counts')).rows[0].track_counts,
    'on',
  )
  const { rows: relations } = await pool.query(
    `SELECT c.oid, i.indrelid IS NOT NULL AS indexed,
            coalesce(t.relname, c.relname) AS table_name
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     LEFT JOIN pg_index i ON i.indexrelid=c.oid
     LEFT JOIN pg_class t ON t.oid=i.indrelid
     WHERE n.nspname=$1 AND c.relkind IN ('r','m','i') ORDER BY c.oid`,
    [schema],
  )
  assert(relations.some((r) => r.indexed) && relations.some((r) => !r.indexed))
  const oids = relations.map((r) => r.oid)
  const readings = []
  async function snapshot(client) {
    const result = await client.query(
      `SELECT pg_stat_get_xact_tuples_returned(id) AS reads
       FROM unnest($1::oid[]) WITH ORDINALITY rel(id,ord) ORDER BY ord`,
      [oids],
    )
    assert.equal(result.rowCount, relations.length)
    return result.rows.map((row) => BigInt(row.reads))
  }
  return {
    db: {
      query: pool.query.bind(pool),
      async connect() {
        const client = await pool.connect()
        let before
        let startedAt
        let probeMs = 0
        async function measure() {
          const start = performance.now()
          const result = await snapshot(client)
          probeMs += performance.now() - start
          return result
        }
        return {
          async query(sql, args) {
            if (sql === isolation) {
              startedAt = performance.now()
              const result = await client.query(sql, args)
              before = await measure()
              return result
            }
            if (sql === 'COMMIT' && before) {
              const after = await measure()
              const byTable = {}
              let rowsRead = 0
              for (const [j, rel] of relations.entries()) {
                const delta = Number(after[j] - before[j])
                assert(
                  Number.isSafeInteger(delta) && delta >= 0,
                  'invalid discovery counter delta',
                )
                if (!delta) continue
                const entry = (byTable[rel.table_name] ??= {
                  heapSequential: 0,
                  indexEntries: 0,
                })
                entry[rel.indexed ? 'indexEntries' : 'heapSequential'] += delta
                rowsRead += delta
              }
              const result = await client.query(sql, args)
              readings.push({
                rowsRead,
                byTable,
                probeMs,
                startedAt,
                committedAt: performance.now(),
              })
              return result
            }
            return client.query(sql, args)
          },
          release: (discard) => client.release(discard),
        }
      },
    },
    take() {
      assert.equal(
        readings.length,
        1,
        'expected exactly one committed queue discovery per decision',
      )
      return readings.pop()
    },
  }
}
