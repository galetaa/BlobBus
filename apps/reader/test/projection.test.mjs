import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { projectNext } from '../dist/projections.js'

test('Late 3/1/2 positions, competing occurrences, finality, orphan and alternate canonical copy', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    db = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), db.end()]))
  await migrateStore(owner, 'reader')
  const h = (n) => Buffer.alloc(32, n),
    a = Buffer.alloc(20, 1)
  const {
    rows: [x],
  } = await owner.query(
    'INSERT INTO reader.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES(55555,$1,$2,0,1) RETURNING id',
    [a, h(1)],
  )
  await owner.query(
    'INSERT INTO reader.scan_cursors(context_id,chain_id,manifest_digest) VALUES($1,55555,$2)',
    [x.id, h(1)],
  )
  const {
    rows: [lane],
  } = await db.query(
    'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,0,$4) RETURNING id',
    [x.id, h(9), a, h(2)],
  )
  async function occurrence(seq, block, final) {
    await db.query(
      "INSERT INTO reader.chain_blocks VALUES(55555,$1,$2,$3,1000,'test',true,$4)",
      [h(block), block, h(block - 1), final],
    )
    const {
      rows: [p],
    } = await db.query(
      `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
      VALUES($1,55555,$2,$3,0,0,'CALLDATA',$4,'{}','','{}',true,true) RETURNING id`,
      [x.id, h(block), h(block), a],
    )
    await db.query(
      "INSERT INTO reader.publication_contents(publication_id,availability,structure_status) VALUES($1,'AVAILABLE','VALID')",
      [p.id],
    )
    await db.query(
      `INSERT INTO reader.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
      VALUES($1,$2,$3,$4,$5,$6,1,0,2,$6,'') ON CONFLICT DO NOTHING`,
      [x.id, h(seq), lane.id, seq, h(seq - 1), h(80)],
    )
    await db.query(
      "INSERT INTO reader.event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version) VALUES($1,$2,'VALID','{}','VALID','AUTHORIZED',1) ON CONFLICT DO NOTHING",
      [x.id, h(seq)],
    )
    await db.query(
      "INSERT INTO reader.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref) VALUES($1,$2,$3,$4,'VALID','fixture','fixture') ON CONFLICT DO NOTHING",
      [x.id, h(seq), h(22), Buffer.alloc(65, 1)],
    )
    await db.query(
      "INSERT INTO reader.event_occurrences SELECT $1,0,context_id,event_id,id,'VALID',true FROM reader.event_signatures WHERE context_id=$2 AND event_id=$3",
      [p.id, x.id, h(seq)],
    )
  }
  const project = async (obs, fin, gap) => {
    const result = await projectNext(db, x.id)
    assert.equal(result.observedSequence, String(obs))
    assert.equal(result.finalizedSequence, String(fin))
    assert.equal(result.finalizedTip, '0x' + h(fin).toString('hex'))
    assert.equal(
      (
        await db.query(
          'SELECT first_gap FROM reader.lane_projections WHERE lane_pk=$1',
          [lane.id],
        )
      ).rows[0].first_gap,
      gap === null ? null : String(gap),
    )
    assert.equal(await projectNext(db, x.id), null)
  }
  await occurrence(3, 13, true)
  await project(0, 0, 1)
  await occurrence(1, 11, true)
  await project(1, 1, 2)
  await occurrence(2, 14, false)
  await project(3, 1, null)
  await db.query(
    'UPDATE reader.chain_blocks SET canonical=false WHERE chain_id=55555 AND block_hash=$1',
    [h(14)],
  )
  await project(1, 1, 2)
  await occurrence(2, 15, false)
  await project(3, 1, null)
  await db.query(
    'UPDATE reader.chain_blocks SET finalized=true WHERE chain_id=55555 AND block_hash=$1',
    [h(15)],
  )
  await project(3, 3, null)
})
