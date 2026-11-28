import test from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { Buffer } from 'node:buffer'
import { migrateStore, verifyStore } from '../dist/migrations.js'
test('Independent schema upgrades, advisory lock, real runtime login grants and forensic records', async (t) => {
  const connection = (role) => {
    const pool = new pg.Pool({ user: 'bb_test_' + role, max: 3 })
    t.after(() => pool.end())
    return pool
  }
  const owner = connection('migrator')
  for (const store of ['reader', 'publisher', 'control']) {
    await migrateStore(owner, store, 1)
    await assert.rejects(verifyStore(owner, store), /MIGRATION_REQUIRED/)
    if (store === 'reader') {
      await migrateStore(owner, store, 8)
      const {
        rows: [ctx],
      } = await owner.query(
        'INSERT INTO reader.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES(17,$1,$2,10,1) RETURNING id',
        [Buffer.alloc(20, 3), Buffer.alloc(32, 3)],
      )
      const block = Buffer.alloc(32, 15)
      await owner.query(
        "INSERT INTO reader.chain_blocks VALUES(17,$1,15,$2,0,'upgrade',true,true)",
        [block, Buffer.alloc(32, 14)],
      )
      await owner.query(
        'INSERT INTO reader.scan_cursors(context_id,chain_id,manifest_digest,last_number,last_hash,finalized_number,finalized_hash) VALUES($1,17,$2,15,$3,15,$3)',
        [ctx.id, Buffer.alloc(32), block],
      )
    }
    await Promise.all([migrateStore(owner, store), migrateStore(owner, store)])
    if (store === 'reader') {
      const {
        rows: [replay],
      } = await owner.query(
        'SELECT j.next_block,j.target_block,s.last_number,s.finalized_number FROM reader.checkpoint_rescans j JOIN reader.scan_cursors s USING(context_id)',
      )
      assert.deepEqual(replay, {
        next_block: '10',
        target_block: '15',
        last_number: '15',
        finalized_number: '15',
      })
    }
    await assert.rejects(migrateStore(owner, store, 1), /DOWNGRADE/)
  }
  const pub = connection('publisher'),
    reader = connection('reader'),
    control = connection('control')
  for (const [pool, name, other] of [
    [pub, 'publisher', 'reader.event_contents'],
    [reader, 'reader', 'publisher.queue_items'],
    [control, 'control', 'publisher.event_contents'],
  ]) {
    await verifyStore(pool, name)
    assert.equal(
      (await pool.query('select current_user as me')).rows[0].me,
      'bb_test_' + name,
    )
    for (const sql of [
      'SELECT * FROM ' + other,
      'SET ROLE bb_migrator',
      'CREATE TABLE ' + name + '.unauthorized(n int)',
    ]) {
      await assert.rejects(pool.query(sql), { code: '42501' })
    }
  }
  const max = 2n ** 64n - 1n
  assert.equal(
    (await pub.query('SELECT $1::publisher.bb_uint64 AS n', [max.toString()]))
      .rows[0].n,
    max.toString(),
  )
  for (const invalid of [String(max + 1n), '-1', '0.5', 'NaN', 'Infinity'])
    await assert.rejects(
      pub.query('SELECT $1::publisher.bb_uint64', [invalid]),
      { code: '23514' },
    )
  const hash = (n) => Buffer.alloc(32, n),
    addr = (n) => Buffer.alloc(20, n)
  for (const [store, pool] of [
    ['reader', reader],
    ['publisher', pub],
  ]) {
    const { id: context } = (
      await owner.query(
        `INSERT INTO ${store}.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES(1,$1,$2,0,1) RETURNING id`,
        [addr(1), hash(2)],
      )
    ).rows[0]
    const { id: lane } = (
      await pool.query(
        `INSERT INTO ${store}.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,0,$4) RETURNING id`,
        [context, hash(3), addr(4), hash(5)],
      )
    ).rows[0]
    const put = (id, payload) =>
      pool.query(
        `INSERT INTO ${store}.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload) VALUES($1,$2,$3,1,$4,$5,1,1,2,$6,$7)`,
        [context, hash(id), lane, hash(0), hash(6), hash(7), payload],
      )
    await put(8, Buffer.alloc(4))
    await put(9, Buffer.alloc(4))
    if (store === 'reader') await put(10, Buffer.alloc(8193))
    else await assert.rejects(put(10, Buffer.alloc(8193)), { code: '23514' })
    await assert.rejects(
      pool.query(`UPDATE ${store}.event_contents SET sequence=2`),
      { code: '42501' },
    )
    await assert.rejects(pool.query(`DELETE FROM ${store}.event_contents`), {
      code: '42501',
    })
  }
  await owner.query(
    "UPDATE control.schema_migrations SET digest='wrong' WHERE version=1",
  )
  await assert.rejects(verifyStore(control, 'control'), /INCOMPATIBLE/)
  await assert.rejects(migrateStore(owner, 'control'), /INCOMPATIBLE/)
})
