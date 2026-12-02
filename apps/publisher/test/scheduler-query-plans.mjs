// Collect EXPLAIN ANALYZE only in an extra read-only selection after the timed campaign.
import assert from 'node:assert/strict'
import { discoverWeightedPlan } from '../dist/queue-plan.js'

function scanRows(plan) {
  const children = (plan.Plans ?? []).reduce(
    (n, child) => n + scanRows(child),
    0,
  )
  // Bitmap Heap Scan counts returned/rechecked heap tuples; its bitmap index
  // children address the same tuples. Index pages and buffer hits have other units.
  if (!plan['Relation Name'] || !plan['Node Type'].includes('Scan'))
    return children
  return (
    plan['Actual Loops'] *
      (plan['Actual Rows'] +
        (plan['Rows Removed by Filter'] ?? 0) +
        (plan['Rows Removed by Index Recheck'] ?? 0)) +
    children
  )
}

export async function schedulerQueryPlans(pool, contextId, now = new Date()) {
  const queries = new Map()
  const measured = {
    async connect() {
      const client = await pool.connect()
      return {
        async query(statement, values) {
          const sql = typeof statement === 'string' ? statement : statement.text
          const args = typeof statement === 'string' ? values : statement.values
          if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
            const { rows } = await client.query(
              'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + sql,
              args,
            )
            const plan = rows[0]['QUERY PLAN'][0].Plan
            const rowsExamined = scanRows(plan)
            const summary = queries.get(sql) ?? {
              sql,
              calls: 0,
              rowsExamined: 0,
              maxRowsExamined: -1,
              planWithMostRows: null,
            }
            summary.calls++
            summary.rowsExamined += rowsExamined
            if (rowsExamined > summary.maxRowsExamined) {
              summary.maxRowsExamined = rowsExamined
              summary.planWithMostRows = plan
            }
            queries.set(sql, summary)
          }
          return client.query(statement, values)
        },
        release: (discard) => client.release(discard),
      }
    },
  }
  const plan = await discoverWeightedPlan(measured, contextId, now, {})
  assert(queries.size, 'read-only discovery must execute captured SQL')
  const statements = [...queries.values()]
  return {
    initial: plan.initial.length,
    candidates: plan.result.headsExamined,
    scanRows: statements.reduce((n, q) => n + q.rowsExamined, 0),
    statements,
  }
}
