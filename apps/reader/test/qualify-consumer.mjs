import { interruptBlobSources, observeOutage } from './archive-outage.mjs'
import { formatApiKey } from '@blobbus/config/api-key'
// Run in a fresh PostgreSQL instance created by packages/db/test/postgres.sh.
// Only the orchestrator receives the devnet path. Each service gets its own allowlisted environment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { testDatabaseUrl } from '../../../packages/db/test/connection.mjs'
import { sha256Hex } from '@blobbus/config'
import { migrateStore } from '@blobbus/db/migrations'
import { observeCalldataReplay } from './a3-replay.mjs'
import { deliveryServer } from '../dist/delivery-api.js'
import { createSubscription } from '../dist/subscriptions.js'
import { openConsumer } from '../../demo-consumer/dist/index.js'
import {
  businessColumns,
  expectedProjection,
  projectionDigest,
} from '../../demo-producer/test/a2-fixture.mjs'
const isArchive = process.env.BB_QUALIFY_SCENARIO === 'A8'
const isJob = process.env.BB_QUALIFY_SCENARIO === 'JOB'
const direct = process.env.BB_QUALIFY_SCENARIO === 'DIRECT'
const expectedEvents = isJob ? 1 : 60
const laneCount = isJob ? 1 : 6
const tip = isJob ? '1' : '10'
const run = promisify(execFile)
const relative = (name) => fileURLToPath(new URL(name, import.meta.url))
const read = (path) => readFileSync(path, 'utf8')
test('A2 independent Electra scan, signed payloads over HTTP, committed consumer effects and lost ACK response', async (t) => {
  const tmp = process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST,
    net = process.env.BB_DEVNET_DIR
  const file = (name, value) => {
    const f = join(tmp, name)
    writeFileSync(f, value, { mode: 0o600 })
    return f
  }
  const dbFile = (name) => file(name, testDatabaseUrl(name))
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    reader = new pg.Pool({ user: 'bb_test_reader' }),
    auth = new pg.Pool({ user: 'bb_test_intake_auth' })
  t.after(() => Promise.all([owner.end(), reader.end(), auth.end()]))
  const deployment = join(net, 'manifest.json'),
    app = join(net, 'dispatch-app.json'),
    appId = JSON.parse(read(app)).appId
  const manifest = {
    PATH: process.env.PATH,
    BB_APP_MANIFEST_FILE: app,
    BB_APP_MANIFEST_SHA256: sha256Hex(readFileSync(app)),
    BB_SCHEMA_DIR: relative('../../../packages/config/schemas'),
  }
  const archiveBaseline = isArchive
    ? JSON.parse(read(join(net, 'consumer-a2.json')))
    : undefined
  const checkpointSource =
    process.env.BB_QUALIFY_SCENARIO === 'CHECKPOINTS' ||
    archiveBaseline?.checkpoints
      ? JSON.parse(read(join(net, 'publisher-a2.json'))).relayReceipts
      : undefined
  if (
    process.env.BB_QUALIFY_SCENARIO === 'CHECKPOINTS' ||
    archiveBaseline?.checkpoints
  )
    assert.equal(checkpointSource.length, 6)
  let checkpoints = []
  const retention = isArchive
    ? await (
        await import('./archive-recovery.mjs')
      ).controlledRetention(
        t,
        process.env.M0_CL,
        { ...archiveBaseline, appId },
        reader,
      )
    : undefined
  const chain = {
    ...manifest,
    BB_DEPLOYMENT_MANIFEST_FILE: deployment,
    BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(readFileSync(deployment)),
    BB_RPC_SOURCE_ID: 'a2-independent',
    BB_EL_URL_FILE: file('el', process.env.M0_EL),
    BB_CL_URL_FILE: file('cl', retention?.base ?? process.env.M0_CL),
  }
  async function cli(entry, action, env) {
    try {
      return (
        await run(process.execPath, [entry, action], { env, timeout: 60000 })
      ).stdout
    } catch (error) {
      throw Error(
        'CLI ' +
          action +
          ' ' +
          (error.stderr
            ?.trim()
            .split('\n')
            .at(-1)
            ?.match(/^[A-Z_]{1,80}$/)?.[0] ?? 'FAILED'),
      )
    }
  }
  const readerEntry = relative('../dist/cli.js'),
    consumerEntry = relative('../../demo-consumer/dist/cli.js')
  const ctx = JSON.parse(
    await cli(readerEntry, 'provision', {
      ...chain,
      BB_MIGRATION_DB_URL_FILE: dbFile('bb_test_migrator'),
    }),
  ).contextId
  const scan = {
    ...chain,
    ...(isArchive
      ? {
          BB_ARCHIVE_CONFIG_FILE: process.env.BB_ARCHIVE_CONFIG_FILE,
          BB_ARCHIVE_CREDENTIAL_FILE: process.env.BB_ARCHIVE_CREDENTIAL_FILE,
        }
      : {}),
    BB_READER_CONTEXT_ID: ctx,
    BB_READER_DB_URL_FILE: dbFile('bb_test_reader'),
  }
  await assert.rejects(
    reader.query('SELECT * FROM publisher.queue_items'),
    (err) => ['42P01', '42501'].includes(err.code),
  )
  await migrateStore(owner, 'control')
  const sub = await createSubscription(reader, ctx, {
      appId,
      name: 'A2 lifecycle',
      start: { mode: 'earliest' },
    }),
    key = randomUUID(),
    secret = randomBytes(32)
  await owner.query(
    "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1,'a2','a2','A2','no-password','{}','operator','ACTIVE')",
    [key],
  )
  await owner.query(
    "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$1,'consumer','local-demo')",
    [key, createHash('sha256').update(secret).digest()],
  )
  await owner.query(
    "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:consume'),($1,$2,$3,'payload:read')",
    [key, Buffer.from(appId.slice(2), 'hex'), sub],
  )
  const api = deliveryServer(reader, auth, ctx, appId),
    base = await api.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => api.close())
  let lost = null,
    confirmedRetry = false
  const proxy = createServer(async (req, res) => {
    try {
      const pieces = []
      for await (const chunk of req) pieces.push(chunk)
      const reply = await globalThis.fetch(base + req.url, {
        method: 'POST',
        headers: {
          authorization: req.headers.authorization,
          'content-type': 'application/json',
        },
        body: Buffer.concat(pieces),
      })
      const body = await reply.text()
      if (reply.ok && req.url.endsWith('/ack')) {
        const receipt = JSON.parse(body)
        if (!lost) {
          lost = receipt.deliveryId
          res.destroy()
          return
        }
        if (
          receipt.deliveryId === lost &&
          receipt.result === 'ALREADY_ACKNOWLEDGED'
        )
          confirmedRetry = true
      }
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(body)
    } catch {
      res.destroy()
    }
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => new Promise((resolve) => proxy.close(resolve)))
  const local = join(tmp, 'consumer.sqlite')
  const runtime = {
    ...manifest,
    BB_CONSUMER_SQLITE: local,
    BB_SUBSCRIPTION_ID: sub,
    BB_CONSUMER_ID: randomUUID(),
    BB_CONSUMER_CAPACITY: '6',
    BB_CONSUMER_API_KEY_FILE: file('bearer', formatApiKey(key, secret)),
    BB_READER_ORIGIN_FILE: file(
      'reader-origin',
      'http://127.0.0.1:' + proxy.address().port,
    ),
  }
  await cli(consumerEntry, 'migrate', {
    PATH: process.env.PATH,
    BB_CONSUMER_SQLITE: local,
  })
  const db = openConsumer(local)
  t.after(() => db.close())
  let outage, checkRecoveredView
  const interrupted =
    isArchive && checkpointSource
      ? await interruptBlobSources(t, scan, file)
      : undefined
  if (interrupted) {
    for (const grant of JSON.parse(read(app)).allowedProducerEpochs)
      await owner.query(
        "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5) ON CONFLICT DO NOTHING",
        [
          key,
          Buffer.from(appId.slice(2), 'hex'),
          Buffer.from(grant.producer.slice(2), 'hex'),
          grant.producerEpoch,
          grant.serviceClasses[0],
        ],
      )
  }
  const deadline = Date.now() + 18 * 60000
  for (;;) {
    assert(Date.now() < deadline, 'finality timeout')
    let result
    try {
      result = JSON.parse(await cli(readerEntry, 'tick', scan))
    } catch (e) {
      if (e.message.endsWith('HEAD_CHANGED')) continue
      throw e
    }
    assert.notEqual(result.scan.state, 'HALT')
    if (interrupted && !outage) {
      outage = await observeOutage({
        reader,
        ctx,
        api,
        bearer: formatApiKey(key, secret),
        baseline: archiveBaseline,
        consume: async () =>
          JSON.parse(await cli(consumerEntry, 'tick', runtime)),
        local: db,
        counts: interrupted.counts,
      })
      if (outage) {
        const { checkPrefixInBrowser } = await import(
          '../../dashboard/test/qualified-event-view.mjs'
        )
        checkRecoveredView = await checkPrefixInBrowser(t, {
          net,
          readerBase: base,
          owner,
          baseline: archiveBaseline,
        })
        interrupted.restore()
      }
    } else await retention?.check()
    const {
      rows: [state],
    } = await reader.query(
      'SELECT count(*) n FROM reader.lane_projections WHERE finalized_sequence=$1',
      [tip],
    )
    if (Number(state.n) === laneCount) {
      // The earlier calldata already establishes every prefix. A later blob
      // creates fresh projection work even when the six tip values stay equal.
      if (direct) {
        const {
          rows: [progress],
        } = await reader.query(
          `SELECT (SELECT count(*) FROM reader.event_occurrences o
               JOIN reader.publications p ON p.id=o.publication_id
               JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
               WHERE o.context_id=$1 AND b.canonical AND b.finalized AND o.record_result='VALID') AS occurrences,
            EXISTS(SELECT 1 FROM reader.projection_work w JOIN reader.lanes l ON l.id=w.lane_pk
               WHERE l.context_id=$1) AS pending`,
          [ctx],
        )
        if (
          Number(progress.occurrences) < 2 * expectedEvents ||
          progress.pending
        )
          continue
      }
      if (!checkpointSource) break
      checkpoints = (
        await reader.query(
          `SELECT '0x'||encode(cp.checkpoint_id,'hex') checkpoint_id,'0x'||encode(l.lane_id,'hex') lane_id,cp.last_sequence,encode(cp.last_event_id,'hex') tip,cp.evidence_state,cp.verified_through,
        '0x'||encode(p.tx_hash,'hex') tx_hash,b.number block_number FROM reader.checkpoint_status cp JOIN reader.lanes l ON l.id=cp.lane_pk JOIN reader.checkpoint_occurrences o ON o.context_id=cp.context_id AND o.checkpoint_id=cp.checkpoint_id
        JOIN reader.publications p ON p.id=o.publication_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        WHERE cp.context_id=$1 AND cp.evidence_state='SATISFIED' AND cp.authorized AND b.canonical AND b.finalized ORDER BY l.lane_id`,
          [ctx],
        )
      ).rows
      if (checkpoints.length === laneCount) break
    }
    if (result.scan.state === 'IDLE' && !result.projection) await sleep(2000)
  }
  const deliveryDeadline = Date.now() + 120000
  let processes = 0
  for (;;) {
    processes++
    const step = JSON.parse(await cli(consumerEntry, 'tick', runtime))
    assert.equal(step.rejected, 0)
    const localCount = db
      .prepare("SELECT count(*) n FROM ack_outbox WHERE state='ACKNOWLEDGED'")
      .get().n
    if (localCount === expectedEvents && confirmedRetry) break
    assert(
      Date.now() < deliveryDeadline,
      `delivery timeout after ${localCount} acknowledged events`,
    )
    if (!step.received) await sleep(200)
  }
  assert(
    lost && confirmedRetry,
    'Lost ACK response must be reconciled after restart',
  )
  const jobs = db
    .prepare('SELECT ' + businessColumns + ' FROM jobs ORDER BY job_id')
    .all()
    .map(Object.values)
  if (!isJob) assert.deepEqual(jobs, expectedProjection())
  const normalized = db
    .prepare(
      'SELECT lower(hex(event_id)) event_id,lane_id,sequence,local_commit_id FROM inbox ORDER BY lane_id,sequence_sort',
    )
    .all()
  const { rows: occurrences } = await reader.query(
    `SELECT encode(e.event_id,'hex') event_id,'0x'||encode(l.lane_id,'hex') lane_id,e.sequence,d.id delivery_id,a.local_commit_id,
    p.transport,encode(p.tx_hash,'hex') tx_hash,encode(p.block_hash,'hex') block_hash,b.number block_number,o.record_index,
    pc.verification_evidence->>'commitment' commitment FROM reader.event_contents e JOIN reader.lanes l ON l.id=e.lane_pk
    JOIN reader.event_occurrences o ON o.context_id=e.context_id AND o.event_id=e.event_id JOIN reader.publications p ON p.id=o.publication_id
    JOIN reader.publication_contents pc ON pc.publication_id=p.id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
    JOIN reader.deliveries d ON d.context_id=e.context_id AND d.event_id=e.event_id JOIN reader.ack_receipts a ON a.delivery_id=d.id
    WHERE e.context_id=$1 AND d.subscription_id=$2 AND d.state='APPLIED' AND b.canonical AND b.finalized AND pc.availability='AVAILABLE'
      AND o.record_result='VALID' AND o.authentic_authorized ORDER BY l.lane_id,e.sequence`,
    [ctx, sub],
  )
  const events = direct
    ? occurrences.filter((e) => e.transport === 'BLOB')
    : occurrences
  if (direct) {
    const receipt = JSON.parse(read(join(net, 'direct-receipt.json')))
    const fallback = occurrences.filter((v) => v.transport === 'CALLDATA')
    assert.equal(fallback.length, expectedEvents)
    assert.equal(new Set(fallback.map((v) => v.event_id)).size, expectedEvents)
    const byId = new Map(events.map((e) => [e.event_id, e]))
    for (const event of fallback) {
      assert.equal('0x' + event.tx_hash, receipt.txHash)
      const published = byId.get(event.event_id)
      assert(published)
      assert(BigInt(event.block_number) < BigInt(published.block_number))
      assert.equal(published.delivery_id, event.delivery_id)
      assert.equal(published.local_commit_id, event.local_commit_id)
    }
  }
  assert.equal(events.length, expectedEvents)
  assert.deepEqual(
    JSON.parse(JSON.stringify(normalized)),
    events.map(({ event_id, lane_id, sequence, local_commit_id }) => ({
      event_id,
      lane_id,
      sequence,
      local_commit_id,
    })),
  )
  const { rows: cursors } = await reader.query(
    "SELECT '0x'||encode(l.lane_id,'hex') lane_id,u.last_acked_sequence sequence,encode(u.last_acked_event_id,'hex') tip FROM reader.subscription_lane_cursors u JOIN reader.lanes l ON l.id=u.lane_pk WHERE u.subscription_id=$1 ORDER BY l.lane_id",
    [sub],
  )
  if (checkpointSource) {
    assert.deepEqual(
      checkpoints.map((c) => ({
        lane_id: c.lane_id,
        sequence: c.verified_through,
        tip: c.tip,
      })),
      cursors,
    )
    assert.deepEqual(
      checkpoints
        .map((c) => [c.checkpoint_id, c.tx_hash, c.block_number])
        .sort(),
      checkpointSource
        .map((c) => [c.checkpoint_id, c.tx_hash, c.block_number])
        .sort(),
    )
  }
  assert.equal(cursors.length, laneCount)
  for (const c of cursors) {
    assert.equal(c.sequence, tip)
    assert(
      normalized.some(
        (row) =>
          row.lane_id === c.lane_id &&
          row.sequence === tip &&
          row.event_id === c.tip,
      ),
    )
  }
  assert.equal(
    db
      .prepare('SELECT count(*) n FROM local_cursors WHERE last_sequence=?')
      .get(tip).n,
    laneCount,
  )
  if (isJob) {
    const origin = JSON.parse(read(join(net, 'ui-draft.json')))
    assert.equal(origin.manifestDigest, manifest.BB_APP_MANIFEST_SHA256)
    assert.equal('0x' + events[0].event_id, origin.eventId)
    assert.equal(lost, events[0].delivery_id)
    assert.deepEqual(jobs, [
      [
        origin.jobId,
        origin.executorId,
        'CREATED',
        origin.taskDigest,
        origin.requestedUnits,
        null,
        null,
        null,
        null,
        null,
      ],
    ])
    writeFileSync(
      join(
        net,
        process.env.BB_JOB_UI_READBACK === '1'
          ? 'consumer-job-ui.json'
          : 'consumer-job.json',
      ),
      JSON.stringify(
        {
          genesis: JSON.parse(read(deployment)).genesisHash,
          registry: JSON.parse(read(deployment)).registryAddress,
          subscriptionId: sub,
          origin,
          events,
          cursors,
          jobs,
          recoveredAck: lost,
          ...(checkpointSource ? { checkpoints } : {}),
          consumerProcessCount: processes,
        },
        null,
        2,
      ) + '\n',
    )
    if (process.env.BB_JOB_UI_READBACK === '1') {
      const { readPublishedJob } = await import(
        '../../dashboard/test/qualified-event-view.mjs'
      )
      await readPublishedJob(t, {
        net,
        readerBase: base,
        owner,
        origin,
        receipt: events[0],
      })
    }
    return
  }
  const { rows: publications } = await reader.query(
    `SELECT p.transport,encode(p.tx_hash,'hex') tx_hash,encode(p.block_hash,'hex') block_hash,
    b.number,encode(pc.batch_hash,'hex') batch_hash,octet_length(pc.retained_blob) blob_bytes,octet_length(pc.retained_bytes) batch_bytes,
    pc.verification_evidence proof,(SELECT count(*) FROM reader.event_occurrences o WHERE o.publication_id=p.id) record_count
    FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
    JOIN reader.publication_contents pc ON pc.publication_id=p.id WHERE p.context_id=$1 AND b.finalized AND b.canonical
      AND pc.availability='AVAILABLE' AND pc.structure_status='VALID' ORDER BY b.number,p.log_index`,
    [ctx],
  )
  assert.equal(
    publications.reduce((n, r) => n + Number(r.record_count), 0),
    direct ? 120 : 60,
  )
  for (const p of publications) {
    if (direct && p.transport === 'CALLDATA') {
      assert.equal(Number(p.record_count), 60)
      assert.equal(p.blob_bytes, null)
      continue
    }
    assert.equal(p.transport, 'BLOB')
    assert.equal(p.blob_bytes, 131072)
    assert.match(p.proof.commitment, /^0x[0-9a-f]{96}$/)
    assert.match(p.proof.proof, /^0x[0-9a-f]{96}$/)
  }
  const {
    rows: [anchor],
  } = await reader.query(
    "SELECT finalized_number,encode(finalized_hash,'hex') finalized_hash FROM reader.scan_cursors WHERE context_id=$1",
    [ctx],
  )
  for (const p of publications)
    assert(BigInt(anchor.finalized_number) >= BigInt(p.number))
  const result = {
    genesis: JSON.parse(read(deployment)).genesisHash,
    registry: JSON.parse(read(deployment)).registryAddress,
    manifestDigest: manifest.BB_APP_MANIFEST_SHA256,
    subscriptionId: sub,
    applied: normalized.length,
    jobsCreated: jobs.filter((j) => j[2] === 'CREATED').length,
    jobsCompleted: jobs.filter((j) => j[2] === 'COMPLETED').length,
    consumedUnits: '18',
    businessSha256: projectionDigest(jobs),
    recoveredAckDelivery: lost,
    ...(checkpointSource ? { checkpoints } : {}),
    consumerProcessCount: processes,
    anchor,
    publications,
    ...(direct
      ? {
          directOccurrences: occurrences.filter(
            (e) => e.transport === 'CALLDATA',
          ),
        }
      : {}),
    cursors,
    events,
  }
  if (retention) {
    assert.equal(result.businessSha256, archiveBaseline.businessSha256)
    assert.deepEqual(result.cursors, archiveBaseline.cursors)
    assert.deepEqual(
      result.events.map((e) => e.event_id),
      archiveBaseline.events.map((e) => e.event_id),
    )
    assert(result.publications.every((p) => p.proof.source === 'archive'))
    if (checkpointSource) {
      assert(outage)
      await checkRecoveredView()
    }
    const evidence = await retention.evidence()
    const writes = []
    const writer = {
      ...scan,
      BB_ARCHIVE_WRITER_KEY_FILE: process.env.BB_ARCHIVE_WRITER_KEY_FILE,
    }
    for (let i = 0; i <= publications.length; i++) {
      const receipt = JSON.parse(await cli(readerEntry, 'archive-tick', writer))
      if (receipt.state === 'IDLE') break
      assert.equal(receipt.state, 'AVAILABLE')
      writes.push(receipt)
    }
    assert.equal(writes.length, publications.length)
    writeFileSync(
      join(net, 'consumer-archive.json'),
      JSON.stringify(
        {
          ...result,
          archive: { ...evidence, writes, ...(outage ? { outage } : {}) },
        },
        null,
        2,
      ) + '\n',
    )
    return
  }
  writeFileSync(
    join(net, direct ? 'consumer-direct.json' : 'consumer-a2.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  if (process.env.BB_QUALIFY_SCENARIO === 'A3')
    await observeCalldataReplay({
      reader,
      ctx,
      sub,
      db,
      base: result,
      net,
      scan: async () => JSON.parse(await cli(readerEntry, 'tick', scan)),
      consume: async () =>
        JSON.parse(await cli(consumerEntry, 'tick', runtime)),
    })
})
