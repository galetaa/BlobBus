import { observeDiscovery } from './discovery-scans.mjs'
import { hostProfile } from './nfr-host.mjs'
import { execFileSync } from 'node:child_process'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { performance } from 'node:perf_hooks'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { discoverWeightedPlan } from '../dist/queue-plan.js'
import { replayWeighted } from '@blobbus/scheduler'

test('100000 durable queue rows, an urgent lane outside the rotating page and 600 replayable metadata selections', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    runtime = new pg.Pool({ user: 'bb_test_publisher' })
  t.after(() => Promise.all([owner.end(), runtime.end()]))
  await migrateStore(owner, 'publisher')
  const fixture = await owner.connect()
  const ctx = '00000000-0000-4000-8000-000000000001'
  const now = new Date('2020-01-01T00:00:00.000Z')
  try {
    await fixture.query('BEGIN')
    await fixture.query('SET LOCAL search_path=publisher,pg_catalog,pg_temp')
    await fixture.query(
      `INSERT INTO contexts VALUES($1,1,decode(repeat('11',20),'hex'),decode(repeat('22',32),'hex'),0,1)`,
      [ctx],
    )
    await fixture.query('INSERT INTO scheduler_state(context_id) VALUES($1)', [
      ctx,
    ])
    await fixture.query(
      `INSERT INTO lanes(id,lane_id,context_id,producer,producer_epoch,stream_id)
      SELECT md5('lane'||i)::uuid,decode(lpad(to_hex(i),64,'0'),'hex'),$1,decode(lpad(to_hex(1+(i-1)%20),40,'0'),'hex'),1,
      decode(lpad(to_hex(i),64,'0'),'hex') FROM generate_series(1,400) i`,
      [ctx],
    )
    await fixture.query(
      'INSERT INTO lane_admission_state(lane_pk) SELECT id FROM lanes',
    )
    await fixture.query(`CREATE TEMP TABLE cohort ON COMMIT DROP AS SELECT lane,seq,
      md5('lane'||lane)::uuid AS lane_pk,decode(lpad(to_hex(lane*1000+seq),64,'0'),'hex') AS event_id,
      decode(lpad(to_hex(CASE WHEN seq=1 THEN 0 ELSE lane*1000+seq-1 END),64,'0'),'hex') AS previous,
      CASE (lane+seq)%4 WHEN 0 THEN 8192 WHEN 1 THEN 0 WHEN 2 THEN 33 ELSE 1024 END AS payload_size
      FROM generate_series(1,400) lane CROSS JOIN generate_series(1,250) seq`)
    await fixture.query(
      `INSERT INTO event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
      SELECT $1,event_id,lane_pk,seq,previous,decode(repeat('aa',32),'hex'),1,1,2,decode(repeat('bb',32),'hex'),decode(repeat('cc',payload_size),'hex') FROM cohort`,
      [ctx],
    )
    await fixture.query(
      `INSERT INTO queue_items(context_id,event_id,lane_pk,sequence,accepted_at,deadline_at,policy_version,admission_size,state,not_before)
      SELECT $1,event_id,lane_pk,seq,$2::timestamptz,
        CASE WHEN lane=400 AND seq=5 THEN $2::timestamptz+interval '1 second' ELSE $2::timestamptz+interval '10 minutes' END,
        1,544+32*((payload_size+31)/32),'QUEUED',$2 FROM cohort`,
      [ctx, now],
    )
    await fixture.query('COMMIT')
    for (const table of [
      'lanes',
      'queue_items',
      'event_contents',
      'lane_queue_heads',
    ])
      await fixture.query('ANALYZE publisher.' + table)
  } finally {
    fixture.release()
  }
  const sizes = await runtime.query(
    'SELECT count(*) AS rows,count(DISTINCT l.producer) AS producers FROM publisher.queue_items q JOIN publisher.lanes l ON l.id=q.lane_pk',
  )
  assert.deepEqual(sizes.rows[0], { rows: '100000', producers: '20' })
  const monitor = await observeDiscovery(runtime)
  const scans = []
  const durations = [],
    probes = [],
    candidateReads = [],
    selectedBytes = [],
    heap = [],
    rss = [],
    trace = createHash('sha256')
  const marker = new Set()
  for (let i = 0; i < 600; i++) {
    const start = performance.now()
    const plan = await discoverWeightedPlan(monitor.db, ctx, now, {})
    durations.push(performance.now() - start)
    const discovery = monitor.take()
    assert(discovery.rowsRead >= plan.initial.length)
    scans.push(discovery)
    const memory = process.memoryUsage()
    heap.push(memory.heapUsed)
    rss.push(memory.rss)
    assert.equal(plan.globalMinimumDeadlineMs, now.getTime() + 1000)
    assert(
      plan.result.service.some(
        (s) => s.source === 'EDF' && BigInt(s.eventId) === 400001n,
      ),
    )
    assert(plan.initial.length <= 256 && plan.result.headsExamined <= 1024)
    assert(plan.candidatesRead <= 1024)
    assert.deepEqual(replayWeighted(plan), plan.result)
    for (const head of [...plan.initial, ...plan.discovered.map((entry) => entry.head)]) marker.add(head.laneId)
    probes.push(plan.result.headsExamined)
    candidateReads.push(plan.candidatesRead)
    selectedBytes.push(plan.result.encodedBytes)
    trace.update(JSON.stringify(plan.result.service))
    // Advance only the discovery page for this frozen-queue microbenchmark.
    // Event/credit/monetary mutations are covered by the separate integration campaign.
    await runtime.query(
      'UPDATE publisher.scheduler_state SET lane_cursor=$2,discovery_producer_cursor=$3 WHERE context_id=$1',
      [ctx, Buffer.from(plan.nextLane.slice(2), 'hex'),
        plan.nextProducer ? Buffer.from(plan.nextProducer.slice(2), 'hex') : null],
    )
  }
  assert.equal(marker.size, 400)
  const d = [...durations].sort((a, b) => a - b)
  const report = {
    kind: 'frozen-queue-metadata-selection',
    commit: execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
    trackedChanges: Boolean(
      execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
        encoding: 'utf8',
      }).trim(),
    ),
    profile: hostProfile().profile,
    queueRows: 100000,
    producers: 20,
    lanes: 400,
    seenLanes: marker.size,
    ticks: durations.length,
    clock: now.toISOString(),
    node: process.version,
    postgres: (await runtime.query('SHOW server_version')).rows[0]
      .server_version,
    p50Ms: d[299],
    p95Ms: d[569],
    p99Ms: d[593],
    maxMs: d[599],
    maxCandidates: Math.max(...probes),
    maxCandidateReads: Math.max(...candidateReads),
    maxDiscoveryRows: Math.max(...scans.map((s) => s.rowsRead)),
    scans,
    traceSha256: trace.digest('hex'),
    durationsMs: durations,
    headsExamined: probes,
    candidateReads,
    encodedBytes: selectedBytes,
    heapUsedBytes: heap,
    rssBytes: rss,
  }
  t.diagnostic(
    JSON.stringify({
      p95Ms: report.p95Ms,
      maxMs: report.maxMs,
      maxCandidates: report.maxCandidates,
      lanes: marker.size,
      trace: report.traceSha256,
    }),
  )
  if (process.env.BB_SCHEDULER_PROFILE_FILE)
    writeFileSync(
      process.env.BB_SCHEDULER_PROFILE_FILE,
      JSON.stringify(report) + '\n',
      { flag: 'wx' },
    )
  assert(
    report.maxDiscoveryRows <= 4096,
    'discovery scan limit exceeded; raw counts retained',
  )
})
