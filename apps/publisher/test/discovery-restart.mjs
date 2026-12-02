import process from 'node:process'
import pg from 'pg'
import { discoverWeightedPlan } from '../dist/queue-plan.js'
const db = new pg.Pool({ user: 'bb_test_publisher' })
try {
  const ctx = process.argv[2]
  const { rows: [state] } = await db.query(
    `SELECT '0x'||encode(discovery_producer_cursor,'hex') AS producer,
            '0x'||encode(lane_cursor,'hex') AS lane FROM publisher.scheduler_state WHERE context_id=$1`, [ctx])
  const plan = await discoverWeightedPlan(db, ctx, new Date(process.argv[3]), {}, 1)
  const { rows: [counts] } = await db.query(
    `SELECT (SELECT count(*)::int FROM publisher.batches WHERE context_id=$1) AS batches,
            (SELECT count(*)::int FROM publisher.batch_reservations WHERE context_id=$1) AS reservations`, [ctx])
  process.stdout.write(JSON.stringify({ revision: plan.revision,
    producerCursor: state.producer, laneCursor: state.lane,
    totalDeficit: plan.base.accounts.reduce((n, a) => n + a.deficit, 0), ...counts }))
} finally { await db.end() }
