import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import process from 'node:process'
import { migrateStore } from '@blobbus/db/migrations'
import { randomUUID } from 'node:crypto'
import {
  runDeliveryReplay,
  submitDeliveryReplay,
  readDeliveryReplay,
} from '../dist/delivery-replays.js'
import { projectNext } from '../dist/projections.js'

export async function checkReplayWorker({
  db,
  owner,
  ctx,
  appId,
  sub,
  principal,
  claimed,
}) {
  const [a, b] = claimed
  const reason = 'Storage is available'
  const submit = (d, key = randomUUID(), body = { reason }) =>
    submitDeliveryReplay(
      db,
      ctx,
      appId,
      principal,
      sub,
      d.deliveryId,
      key,
      body,
      randomUUID(),
    )
  const read = (op) =>
    readDeliveryReplay(db, ctx, appId, op.operationId, principal, false)
  const pending = await submit(a)
  await owner.query(
    "UPDATE reader.delivery_replays SET submitted_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",
    [pending.operationId],
  )
  assert(await runDeliveryReplay(db, ctx))
  assert.equal((await read(pending)).error, 'REPLAY_EXPIRED')
  const stopped = await submit(a)
  await owner.query(
    "UPDATE reader.scan_cursors SET halted_reason='FINALIZED_HISTORY_MISMATCH' WHERE context_id=$1",
    [ctx],
  )
  await assert.rejects(submit(b), /READER_HALTED/)
  assert(await runDeliveryReplay(db, ctx))
  assert.equal((await read(stopped)).error, 'READER_HALTED')
  await owner.query(
    'UPDATE reader.scan_cursors SET halted_reason=NULL WHERE context_id=$1',
    [ctx],
  )
  const blocked = await submit(a)
  await owner.query(
    'INSERT INTO reader.projection_work(lane_pk) SELECT lane_pk FROM reader.deliveries WHERE id=$1 ON CONFLICT DO NOTHING',
    [a.deliveryId],
  )
  assert(await runDeliveryReplay(db, ctx))
  assert.equal((await read(blocked)).error, 'REPLAY_BLOCKED')
  await assert.rejects(submit(a), /REPLAY_BLOCKED/)
  await projectNext(db, ctx)
  const key = randomUUID()
  const [one, duplicate] = await Promise.all([submit(a, key), submit(a, key)])
  assert.deepEqual(one, duplicate)
  await assert.rejects(
    submit(a, key, { reason: reason + ' once' }),
    /IDEMPOTENCY_KEY_REUSED/,
  )
  await assert.rejects(submit(b, key), /IDEMPOTENCY_KEY_REUSED/)
  await assert.rejects(submit(a), /REPLAY_PENDING/)
  assert.equal(
    await readDeliveryReplay(
      db,
      ctx,
      appId,
      one.operationId,
      randomUUID(),
      false,
    ),
    null,
  )
  assert.equal(
    (
      await readDeliveryReplay(
        db,
        ctx,
        appId,
        one.operationId,
        randomUUID(),
        true,
      )
    ).deliveryId,
    a.deliveryId,
  )
  const two = await submit(b)
  await owner.query(
    `CREATE FUNCTION reader.test_replay_rollback() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'INJECTED_FINAL_WRITE'; END $$`,
  )
  await owner.query(
    `CREATE TRIGGER test_replay_rollback BEFORE UPDATE OF finished_at ON reader.delivery_replays FOR EACH ROW EXECUTE FUNCTION reader.test_replay_rollback()`,
  )
  try {
    await assert.rejects(runDeliveryReplay(db, ctx), /INJECTED_FINAL_WRITE/)
    const before = await db.query(
      `SELECT d.state,d.replay_generation,e.replayed_at FROM reader.deliveries d JOIN reader.dlq_entries e ON e.delivery_id=d.id WHERE d.id=ANY($1::uuid[])`,
      [[a.deliveryId, b.deliveryId]],
    )
    assert.equal(before.rowCount, 2)
    for (const row of before.rows)
      assert.deepEqual(row, {
        state: 'DLQ',
        replay_generation: 0,
        replayed_at: null,
      })
    assert.equal((await read(one)).status, 'PENDING')
  } finally {
    await owner.query(
      'DROP TRIGGER test_replay_rollback ON reader.delivery_replays',
    )
    await owner.query('DROP FUNCTION reader.test_replay_rollback()')
  }
  if (process.env.BB_TEST_DLQ_RESTORE_FILE) {
    await migrateStore(owner, 'publisher')
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(
          new URL('../../../packages/ops/src/recovery-cli.ts', import.meta.url),
        ),
        'postgres',
        'drill',
      ],
      { env: { ...process.env, PGUSER: 'bb_test_migrator' }, timeout: 60000 },
    )
    const drill = JSON.parse(stdout)
    assert.equal(drill.state, 'PASSED')
    assert.match(drill.logicalSha256, /^[a-f0-9]{64}$/)
    const { rows: outcomes } = await db.query(
      "SELECT coalesce(error_code,'PENDING') AS state,count(*)::int AS count FROM reader.delivery_replays WHERE context_id=$1 GROUP BY 1 ORDER BY 1",
      [ctx],
    )
    assert.deepEqual(
      outcomes.map((o) => o.count),
      [2, 1, 1, 1],
    )
    await writeFile(
      process.env.BB_TEST_DLQ_RESTORE_FILE,
      JSON.stringify(
        {
          source: 'ISOLATED_POSTGRESQL_RESTORE',
          outcomes,
          logicalSha256: drill.logicalSha256,
          restoreAndVerifyMs: drill.restoreAndVerifyMs,
          state: drill.state,
        },
        null,
        2,
      ) + '\n',
    )
  }
  const workers = await Promise.all(
    Array.from({ length: 5 }, () => runDeliveryReplay(db, ctx)),
  )
  assert.equal(workers.filter(Boolean).length, 2)
  for (const [op, delivery] of [
    [one, a],
    [two, b],
  ]) {
    const final = await read(op)
    assert.equal(final.status, 'SUCCEEDED')
    assert.equal(final.result.replayGeneration, 1)
    assert.equal(final.eventId, delivery.eventId)
    assert.equal(final.laneId, delivery.laneId)
    assert.equal(final.sequence, delivery.event.sequence)
  }
  assert.deepEqual(await submit(a, key), await read(one))
  await assert.rejects(
    db.query(
      "UPDATE reader.delivery_replays SET error_code='REPLAY_BLOCKED' WHERE id=$1",
      [one.operationId],
    ),
    /IMMUTABLE/,
  )
}
