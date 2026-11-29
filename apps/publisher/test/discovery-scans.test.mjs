import assert from 'node:assert/strict'
import test from 'node:test'
import pg from 'pg'
import { inTransaction } from '@blobbus/db/transaction'
import { observeDiscovery } from './discovery-scans.mjs'

test('discovery counts filtered sequential tuples and heap-free index entries only on its own backend', async (t) => {
  const admin = new pg.Pool(),
    runtime = new pg.Pool({ user: 'bb_test_publisher', max: 2 })
  t.after(() => Promise.all([admin.end(), runtime.end()]))
  await admin.query('CREATE SCHEMA scan_calibration')
  await admin.query(
    'CREATE TABLE scan_calibration.items(k integer PRIMARY KEY)',
  )
  await admin.query(
    'INSERT INTO scan_calibration.items SELECT generate_series(1,37)',
  )
  await admin.query('VACUUM (ANALYZE) scan_calibration.items')
  await admin.query(
    'GRANT USAGE ON SCHEMA scan_calibration TO bb_test_publisher',
  )
  await admin.query(
    'GRANT SELECT ON scan_calibration.items TO bb_test_publisher',
  )
  const monitor = await observeDiscovery(runtime, 'scan_calibration')
  const isolation = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
  await inTransaction(monitor.db, async (c) => {
    await c.query(isolation)
    await c.query('SET LOCAL enable_indexscan=off')
    await c.query('SET LOCAL enable_bitmapscan=off')
    assert.equal(
      (await c.query('SELECT * FROM scan_calibration.items WHERE k=100'))
        .rowCount,
      0,
    )
    await runtime.query('SELECT * FROM scan_calibration.items')
  })
  assert.deepEqual(monitor.take().byTable, {
    items: { heapSequential: 37, indexEntries: 0 },
  })
  await inTransaction(monitor.db, async (c) => {
    await c.query(isolation)
    await c.query('SET LOCAL enable_seqscan=off')
    const sql = 'SELECT k FROM scan_calibration.items WHERE k BETWEEN 3 AND 5'
    const plan = (await c.query('EXPLAIN (FORMAT JSON) ' + sql)).rows[0][
      'QUERY PLAN'
    ][0].Plan
    assert.equal(plan['Node Type'], 'Index Only Scan')
    assert.equal((await c.query(sql)).rowCount, 3)
  })
  assert.deepEqual(monitor.take().byTable, {
    items: { heapSequential: 0, indexEntries: 3 },
  })
  await assert.rejects(
    inTransaction(monitor.db, async (c) => {
      await c.query(isolation)
      await c.query('SELECT * FROM scan_calibration.items')
      throw new Error('discard calibration')
    }),
    /discard calibration/,
  )
  assert.throws(() => monitor.take(), /expected exactly one/)
})
