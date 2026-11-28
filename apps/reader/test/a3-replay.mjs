// Continue the already-applied A2 subscription and SQLite DB across the second publication.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  businessColumns,
  projectionDigest,
} from '../../demo-producer/test/a2-fixture.mjs'
export async function observeCalldataReplay({
  reader,
  ctx,
  sub,
  db,
  base,
  scan,
  consume,
  net,
}) {
  const local = () => ({
    inbox: db
      .prepare(
        'SELECT lower(hex(event_id)) event_id,lane_key,sequence,local_commit_id FROM inbox ORDER BY lane_key,sequence_sort',
      )
      .all(),
    cursors: db
      .prepare(
        'SELECT lane_key,last_sequence,lower(hex(last_event_id)) tip,revision FROM local_cursors ORDER BY lane_key',
      )
      .all(),
    jobs: db
      .prepare('SELECT ' + businessColumns + ' FROM jobs ORDER BY job_id')
      .all()
      .map(Object.values),
    acks: db
      .prepare(
        'SELECT delivery_id,state,local_commit_id FROM ack_outbox ORDER BY id',
      )
      .all(),
  })
  const remote = async () =>
    (
      await reader.query(
        `SELECT d.id,d.state,a.local_commit_id FROM reader.deliveries d JOIN reader.ack_receipts a ON a.delivery_id=d.id WHERE d.subscription_id=$1 ORDER BY d.id`,
        [sub],
      )
    ).rows
  const before = local(),
    earlier = await remote()
  assert.equal(before.inbox.length, 60)
  assert.equal(earlier.length, 60)
  const deadline = Date.now() + 22 * 60000
  let occurrences
  for (;;) {
    assert(Date.now() < deadline, 'A3 calldata finality timeout')
    let tick
    try {
      tick = await scan()
    } catch (e) {
      if (e.message.endsWith('HEAD_CHANGED')) continue
      throw e
    }
    assert.notEqual(tick.scan.state, 'HALT')
    occurrences = (
      await reader.query(
        `SELECT encode(o.event_id,'hex') event_id,encode(sig.signature_hash,'hex') signature_hash,
      p.transport,encode(p.publisher,'hex') payer,encode(p.tx_hash,'hex') tx_hash,encode(p.block_hash,'hex') block_hash,b.number block_number,
      o.record_index,encode(pc.batch_hash,'hex') batch_hash,octet_length(pc.retained_bytes) batch_bytes FROM reader.event_occurrences o
      JOIN reader.publications p ON p.id=o.publication_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      JOIN reader.publication_contents pc ON pc.publication_id=p.id JOIN reader.event_signatures sig ON sig.id=o.signature_id
      WHERE o.context_id=$1 AND b.canonical AND b.finalized AND o.record_result='VALID' AND o.authentic_authorized
        AND pc.structure_status='VALID' AND pc.availability='AVAILABLE' ORDER BY o.event_id,p.transport`,
        [ctx],
      )
    ).rows
    if (occurrences.length >= 120) break
    if (tick.scan.state === 'IDLE') await sleep(1500)
  }
  // Poll after the newly verified calldata occurrence and after every dirtied lane was reprojected.
  for (let i = 0; i < 8; i++) {
    const step = await scan()
    if (!step.projection) break
  }
  const end = await consume()
  assert.equal(end.received, 0)
  assert.equal(end.applied, 0)
  const after = local()
  assert.deepEqual(after, before)
  assert.deepEqual(await remote(), earlier)
  assert.equal(occurrences.length, 120)
  const ids = before.inbox.map((x) => x.event_id)
  for (const id of ids) {
    const [blob, calldata, ...more] = occurrences.filter(
      (x) => x.event_id === id,
    )
    assert.equal(more.length, 0)
    assert.equal(blob.transport, 'BLOB')
    assert.equal(calldata.transport, 'CALLDATA')
    assert.equal(calldata.signature_hash, blob.signature_hash)
    assert.notEqual(calldata.payer, blob.payer)
    assert.notEqual(calldata.tx_hash, blob.tx_hash)
    assert(BigInt(calldata.block_number) > BigInt(blob.block_number))
  }
  const assertions = {
    logicalEvents: (
      await reader.query(
        'SELECT count(*) FROM reader.event_contents WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].count,
    finalizedOccurrences: occurrences.length,
    inboxRows: before.inbox.length,
    localCursors: after.cursors.map((c) => ({
      sequence: c.last_sequence,
      tip: c.tip,
      revision: c.revision,
    })),
    durableDeliveries: earlier.length,
    postReplayPoll: end.received,
    businessSha256: projectionDigest(after.jobs),
  }
  assert.equal(assertions.logicalEvents, '60')
  assert.equal(assertions.businessSha256, base.businessSha256)
  writeFileSync(
    join(net, 'consumer-a3.json'),
    JSON.stringify(
      {
        genesis: base.genesis,
        registry: base.registry,
        subscriptionId: sub,
        ...assertions,
        occurrences,
      },
      null,
      2,
    ) + '\n',
  )
}
