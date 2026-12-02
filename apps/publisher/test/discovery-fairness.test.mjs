import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import test, { before, after } from 'node:test'
import process from 'node:process'
import { URL } from 'node:url'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { inTransaction } from '@blobbus/db/transaction'
import { replayWeighted, selectWeighted } from '@blobbus/scheduler'
import { discoverWeightedPlan, discoverFifoPlan } from '../dist/queue-plan.js'
import { applyFairProgress, loadFairAccounts, loadFairCursor } from '../dist/fair-state.js'
import { observeDiscovery } from './discovery-scans.mjs'
import { schedulerQueryPlans } from './scheduler-query-plans.mjs'

// REQ-SCH-004/011, BB-044/045/048. Metadata fixtures deliberately bypass crypto
// admission: these tests cover the real PostgreSQL selection/CAS, not signing.
const owner = new pg.Pool({ user: 'bb_test_migrator' })
const runtime = new pg.Pool({ user: 'bb_test_publisher' })
const now = new Date('2020-01-01T00:00:00.000Z')
const hex = (n, bytes) => '0x' + BigInt(n).toString(16).padStart(bytes * 2, '0')
const bytes = (value) => value ? Buffer.from(value.slice(2), 'hex') : null
before(() => migrateStore(owner, 'publisher'))
after(() => Promise.all([owner.end(), runtime.end()]))

async function fixture({ split = 1, depth = 512, producers = 3, payload = 256,
  delayed = false, urgentDelayed = false } = {}) {
  const ctx = randomUUID(), lanes = []
  for (let producer = 1, lane = 1; producer <= producers; producer++) {
    const count = producer === 1 ? split : 1
    for (let stream = 0; stream < count; stream++, lane++)
      lanes.push({ producer, lane,
        depth: Math.floor(depth / count) + Number(stream < depth % count) })
  }
  await inTransaction(owner, async (c) => {
    await c.query('SET LOCAL search_path=publisher,pg_catalog,pg_temp')
    await c.query(
      `INSERT INTO contexts VALUES($1::uuid,1,decode(repeat('11',20),'hex'),
       decode(repeat(replace($1::text,'-',''),2),'hex'),0,1)`, [ctx])
    await c.query('INSERT INTO scheduler_state(context_id) VALUES($1)', [ctx])
    await c.query(
      `CREATE TEMP TABLE fixture_lanes ON COMMIT DROP AS
       SELECT *,md5($1||'lane'||lane)::uuid AS lane_pk
       FROM jsonb_to_recordset($2::jsonb) a(producer integer,lane integer,depth integer)`,
      [ctx, JSON.stringify(lanes)])
    await c.query(
      `INSERT INTO lanes(id,lane_id,context_id,producer,producer_epoch,stream_id)
       SELECT lane_pk,decode(replace($1::text,'-','')||lpad(to_hex(lane),32,'0'),'hex'),$1::uuid,
              decode(lpad(to_hex(producer),40,'0'),'hex'),1,
              decode(lpad(to_hex(lane),64,'0'),'hex') FROM fixture_lanes`, [ctx])
    await c.query('INSERT INTO lane_admission_state(lane_pk) SELECT lane_pk FROM fixture_lanes')
    await c.query(
      `CREATE TEMP TABLE cohort ON COMMIT DROP AS
       SELECT l.lane_pk,l.producer,seq,decode(lpad(to_hex(lane*1000000::bigint+seq),64,'0'),'hex') AS event_id,
              decode(lpad(to_hex(CASE WHEN seq=1 THEN 0 ELSE lane*1000000::bigint+seq-1 END),64,'0'),'hex') AS previous
       FROM fixture_lanes l CROSS JOIN LATERAL generate_series(1,l.depth) seq`)
    await c.query(
      `INSERT INTO event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
       SELECT $1,event_id,lane_pk,seq,previous,decode(repeat('aa',32),'hex'),1,1,2,
              decode(repeat('bb',32),'hex'),decode(repeat('cc',$2),'hex') FROM cohort`, [ctx, payload])
    await c.query(
      `INSERT INTO queue_items(context_id,event_id,lane_pk,sequence,accepted_at,deadline_at,policy_version,admission_size,state,not_before)
       SELECT $1,event_id,lane_pk,seq,$2,$2::timestamptz+
       CASE WHEN $6::boolean AND producer=1 THEN interval '1 second' ELSE interval '10 minutes' END,1,$3,'QUEUED',
       CASE WHEN $4::boolean AND (producer=1 OR $5::boolean) THEN $2::timestamptz+interval '1 hour' ELSE $2::timestamptz END FROM cohort`,
      [ctx, now, 544 + 32 * Math.ceil(payload / 32), Boolean(delayed), delayed === 'all', urgentDelayed])
  })
  return ctx
}
function transcript(plan) {
  return {
    service: plan.result.service.map(({ producer, bytes, source, selectionMode }) =>
      [producer, bytes, source, selectionMode]),
    earned: plan.result.earned,
    accounts: plan.result.state.accounts.map(({ producer, weight, deficit, lastCreditedRound }) =>
      ({ producer, weight, deficit, lastCreditedRound })),
    round: plan.result.state.round, cursor: plan.result.state.cursor,
    encodedBytes: plan.result.encodedBytes,
  }
}
function bounds(plan) {
  assert(plan.initial.length <= 256)
  assert(plan.result.headsExamined <= plan.candidatesRead)
  assert(plan.candidatesRead <= 1024)
  assert(plan.result.service.length <= 256)
  assert(plan.result.encodedBytes <= 126972)
  assert.deepEqual(replayWeighted(plan), plan.result)
  const serialized = JSON.parse(JSON.stringify(plan, (_key, value) =>
    typeof value === 'bigint' ? String(value) : value))
  assert.deepEqual(replayWeighted(serialized), plan.result)
}

test('512 singleton streams cannot change producer service, credits or deprive a third producer', async (t) => {
  const unsplit = await fixture(), split = await fixture({ split: 512 })
  const observer = await observeDiscovery(runtime)
  for (const weights of [{}, { [hex(1, 20)]: 7, [hex(2, 20)]: 2 }]) {
    const baseline = await discoverWeightedPlan(observer.db, unsplit, now, weights)
    const baselineScans = observer.take().rowsRead
    const actual = await discoverWeightedPlan(observer.db, split, now, weights)
    const splitScans = observer.take().rowsRead
    bounds(baseline); bounds(actual)
    assert.deepEqual(transcript(actual), transcript(baseline))
    assert.equal(new Set(actual.result.service.map((s) => s.producer)).size, 3)
    assert(baselineScans <= 4096 && splitScans <= 4096)
    t.diagnostic(JSON.stringify({ weights, baselineScans, splitScans,
      splitHeads: actual.result.headsExamined, splitCandidates: actual.candidatesRead }))
  }
})

test('deep saturated lanes preserve the same split-invariant service with bounded actual SQL scans', async (t) => {
  const unsplit = await fixture({ depth: 5000 }), split = await fixture({ split: 512, depth: 5000 })
  const cold = new pg.Pool({ user: 'bb_test_publisher', max: 1 })
  t.after(() => cold.end())
  const observer = await observeDiscovery(cold)
  const baseline = await discoverWeightedPlan(observer.db, unsplit, now, {})
  const baselineScans = observer.take().rowsRead
  const actual = await discoverWeightedPlan(observer.db, split, now, {})
  const splitScans = observer.take().rowsRead
  bounds(baseline); bounds(actual)
  assert.deepEqual(transcript(actual), transcript(baseline))
  assert(baselineScans <= 4096 && splitScans <= 4096)
  t.diagnostic(JSON.stringify({ baselineScans, splitScans, queuedPerProducer: 5000 }))
})

test('bounded discovery rotates past 128 producers without stream-dependent starvation', async () => {
  const ctx = await fixture({ split: 256, depth: 256, producers: 257 })
  const seen = new Set()
  const observer = await observeDiscovery(runtime)
  for (let tick = 0; tick < 4; tick++) {
    const plan = await discoverWeightedPlan(observer.db, ctx, now, {})
    assert(observer.take().rowsRead <= 4096)
    bounds(plan)
    for (const head of plan.initial) seen.add(head.producer)
    // This frozen-queue coverage test advances discovery only, as a successful
    // WAIT does. No fabricated service debit or event reservation is persisted.
    await runtime.query(
      `UPDATE publisher.scheduler_state SET lane_cursor=$2,discovery_producer_cursor=$3,
       revision=revision+1 WHERE context_id=$1 AND revision=$4`,
      [ctx, bytes(plan.nextLane), bytes(plan.nextProducer), plan.revision])
  }
  assert.equal(seen.size, 257)
})

test('4096 singleton streams cannot turn producer discovery into an unbounded scan', async (t) => {
  // The planner knows about an existing context before the new hot context
  // is admitted. This exercises the interval before the next auto-analyze.
  await fixture({ split: 128, depth: 128 })
  await owner.query('ANALYZE publisher.lane_queue_heads')
  const ctx = await fixture({ split: 4096, depth: 4096 })
  const observer = await observeDiscovery(runtime)
  const plan = await discoverWeightedPlan(observer.db, ctx, now, {})
  const scans = observer.take()
  bounds(plan)
  t.diagnostic(JSON.stringify(scans))
  assert(scans.rowsRead <= 4096)
  assert.equal(new Set(plan.result.service.map((s) => s.producer)).size, 3)

  // Resume the page after the heavily split producer on a generic prepared
  // plan. Both producer and lane cursor predicates must remain index bounds.
  await runtime.query(`UPDATE publisher.scheduler_state SET discovery_producer_cursor=$2,
    lane_cursor=$3 WHERE context_id=$1`, [ctx, bytes(hex(2, 20)),
    Buffer.from(ctx.replaceAll('-', '') + (4000).toString(16).padStart(32, '0'), 'hex')])
  const warm = new pg.Pool({ user: 'bb_test_publisher', max: 1, options: '-c plan_cache_mode=force_generic_plan' })
  t.after(() => warm.end())
  const resumedObserver = await observeDiscovery(warm)
  const resumed = await discoverWeightedPlan(resumedObserver.db, ctx, now, {})
  const resumedScans = resumedObserver.take()
  t.diagnostic(JSON.stringify({ resumedRowsRead: resumedScans.rowsRead }))
  assert(resumedScans.rowsRead <= 4096)
  bounds(resumed)
  assert.equal(new Set(resumed.result.service.map((s) => s.producer)).size, 3)
})

test('4096 delayed heads cannot hide eligible producers or exhaust the metadata scan budget', async (t) => {
  for (const scenario of [{ delayed: true }, { delayed: true, urgentDelayed: true }, { delayed: 'all' }]) {
    const ctx = await fixture({ split: 4096, depth: 4096, ...scenario })
    const cold = new pg.Pool({ user: 'bb_test_publisher', max: 1 })
    try {
      const observer = await observeDiscovery(cold)
      const plan = await discoverWeightedPlan(observer.db, ctx, now, {})
      const scans = observer.take()
      bounds(plan)
      const plans = await schedulerQueryPlans(cold, ctx, now)
      t.diagnostic(JSON.stringify({ scenario, ...scans, explainedScans: plans.scanRows }))
      assert.equal(new Set(plan.result.service.map((s) => s.producer)).size, scenario.delayed === 'all' ? 0 : 2)
      assert.equal(plan.globalMinimumDeadlineMs, scenario.delayed === 'all' ? null : now.getTime() + 600000)
      assert(!plan.result.service.some((s) => s.producer === hex(1, 20)))
      assert(scans.rowsRead <= 4096 && plans.scanRows <= 4096)
    } finally { await cold.end() }
  }
})

test('concurrent empty progress has one CAS winner and survives a new worker process', async () => {
  const ctx = await fixture({ split: 512, payload: 8192 })
  const first = await discoverWeightedPlan(runtime, ctx, now, {}, 1)
  const second = await discoverWeightedPlan(runtime, ctx, now, {}, 1)
  assert.deepEqual(first, second)
  assert.equal(first.result.service.length, 0)
  const saved = await Promise.allSettled([first, second].map((plan) =>
    inTransaction(runtime, (c) => applyFairProgress(c, ctx, plan))))
  assert.equal(saved.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(saved.find((r) => r.status === 'rejected').reason.message, /STALE_SCHEDULER_STATE/)
  const fresh = JSON.parse(execFileSync(process.execPath,
    [new URL('./discovery-restart.mjs', import.meta.url).pathname, ctx, now.toISOString()],
    { encoding: 'utf8' }))
  assert.equal(fresh.revision, String(BigInt(first.revision) + 1n))
  assert.equal(fresh.producerCursor, first.result.state.cursor ?? first.nextProducer)
  assert.equal(fresh.laneCursor, first.nextLane)
  assert.equal(fresh.totalDeficit, 1024)
  assert.equal(fresh.batches, 0)
  assert.equal(fresh.reservations, 0)
})

test('weighted service across a producer-page boundary matches the full snapshot with carried credits', async (t) => {
  for (const profile of [
    { heavy: true, payload: 256, depth: 200, ticks: 12 },
    { heavy: false, payload: 256, depth: 4, ticks: 12 },
    { heavy: false, payload: 8192, depth: 4, ticks: 24 },
  ]) {
  const ctx = await fixture({ producers: 256, depth: profile.depth, payload: profile.payload })
  const weights = profile.heavy
    ? Object.fromEntries(Array.from({ length: 128 }, (_, i) => [hex(i + 1, 20), 100])) : {}
  // Freeze the metadata backlog and carry only the policy projection. This
  // isolates discovery from transport and does not claim to publish repeated
  // event IDs or to create real paid service without reservations.
  await owner.query('UPDATE publisher.scheduler_state SET producer_cursor=$2 WHERE context_id=$1',
    [ctx, bytes(hex(120, 20))])
  const { rows } = await runtime.query(
    `SELECT l.producer,l.lane_id,q.event_id,q.sequence,e.previous_event_id,q.accepted_at,q.deadline_at,q.admission_size
     FROM publisher.queue_items q JOIN publisher.lanes l ON l.id=q.lane_pk
     JOIN publisher.event_contents e ON e.context_id=q.context_id AND e.event_id=q.event_id
     WHERE q.context_id=$1 ORDER BY l.producer,l.lane_id,q.sequence`, [ctx])
  const heads = rows.map((r) => ({ producer: '0x' + r.producer.toString('hex'),
    laneId: '0x' + r.lane_id.toString('hex'), eventId: '0x' + r.event_id.toString('hex'),
    previousEventId: '0x' + r.previous_event_id.toString('hex'), sequence: BigInt(r.sequence),
    effectiveDeadlineMs: r.deadline_at.getTime(), acceptedAtMs: r.accepted_at.getTime(),
    marginalBytes: r.admission_size }))
  const initial = heads.filter((h) => h.sequence === 1n)
  const byPosition = new Map(heads.map((h) => [h.laneId + '/' + h.sequence, h]))
  const project = (result, previous) => ({
    service: result.service.map(({ producer, bytes, source, selectionMode }) => [producer, bytes, source, selectionMode]),
    earned: result.earned, cursor: result.state.cursor, round: result.state.round,
    accounts: [...new Map([...previous, ...result.state.accounts].map((a) => [a.producer, a])).values()]
      .sort((a, b) => a.producer.localeCompare(b.producer))
      .filter((a) => a.lastCreditedRound >= 0n || a.deficit > 0)
      .map(({ producer, weight, deficit, lastCreditedRound }) => ({ producer, weight, deficit, lastCreditedRound })),
  })
  let selected = 0, boundedProgress = 0
  for (let tick = 0; tick < profile.ticks; tick++) {
    const cursor = await loadFairCursor(runtime, ctx)
    const accounts = await loadFairAccounts(runtime, ctx, initial.map((h) => h.producer), weights)
    const plan = await discoverWeightedPlan(runtime, ctx, now, weights)
    // A bounded page can stop at the next global producer before the general
    // visit budget. Compare with the full snapshot at that same visit boundary;
    // it must not invent a round or re-credit the first producer of the page.
    const oracle = selectWeighted(initial, { round: cursor.round, cursor: cursor.cursor, accounts },
      { nowMs: now.getTime(), visitLimit: plan.result.producerPageExhausted ? plan.result.visits : 4096 })
    let step = oracle.next()
    while (!step.done) step = oracle.next(byPosition.get(step.value.laneId + '/' + (step.value.sequence + 1n)))
    bounds(plan)
    assert.deepEqual(project(plan.result, accounts), project(step.value, accounts), `bounded SQL service differs from full snapshot at tick ${tick}`)
    await inTransaction(runtime, (client) => applyFairProgress(client, ctx, plan))
    selected += plan.result.service.length
    boundedProgress += Number(plan.result.producerPageExhausted === true)
  }
  t.diagnostic(JSON.stringify({ profile, selected, boundedProgress }))
  assert(selected > 0 && (profile.heavy || boundedProgress > 0))
  }
})

test('optional discovery metrics match actual transaction reads and cannot change a decision', async () => {
  const ctx = await fixture({ split: 512 })
  const outer = await observeDiscovery(runtime)
  const captured = []
  const plan = await discoverWeightedPlan(outer.db, ctx, now, {}, 4096,
    (counts) => captured.push(counts))
  assert.deepEqual(captured, [{ scannedRows: outer.take().rowsRead, candidateEvents: plan.candidatesRead }])
  assert.deepEqual(await discoverWeightedPlan(runtime, ctx, now, {}, 4096,
    () => { throw Error('TELEMETRY_SINK_FAILED') }), plan)
  const fifoCounts = []
  const fifo = await discoverFifoPlan(outer.db, ctx, now, 2000,
    (counts) => fifoCounts.push(counts))
  assert.deepEqual(fifoCounts, [{ scannedRows: outer.take().rowsRead,
    candidateEvents: fifo.initial.length + fifo.successors.length }])
  assert.deepEqual(await discoverFifoPlan(runtime, ctx, now), fifo)

  // A real SQL error aborts the optional probe's savepoint, not the selection.
  let unavailableCalls = 0
  const unavailable = {
    async connect() {
      const client = await runtime.connect()
      return {
        query(sql, args) {
          if (typeof sql === 'string' && sql.includes('pg_stat_get_xact_tuples_returned'))
            return client.query('SELECT 1/0')
          return client.query(sql, args)
        },
        release: (discard) => client.release(discard),
      }
    },
  }
  const retained = await discoverWeightedPlan(unavailable, ctx, now, {}, 4096,
    () => { unavailableCalls++ })
  assert.deepEqual(retained, plan)
  assert.equal(unavailableCalls, 0, 'an unavailable counter must not report a fabricated zero')
})
