import { checkReplayWorker } from './replay-worker.mjs'
import { formatApiKey } from '@blobbus/config/api-key'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { URLSearchParams } from 'node:url'
import pg from 'pg'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { deliveryServer } from '../dist/delivery-api.js'
import { createSubscription } from '../dist/subscriptions.js'
import { claimHeads } from '../dist/delivery-claims.js'
import {
  acknowledge,
  rejectDelivery,
  replayDelivery,
} from '../dist/delivery-outcomes.js'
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
  async function occurrence(
    seq,
    block,
    final,
    targetLane = lane.id,
    identity = h(seq),
  ) {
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
      [x.id, identity, targetLane, seq, h(seq - 1), h(80)],
    )
    await db.query(
      "INSERT INTO reader.event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version) VALUES($1,$2,'VALID','{}','VALID','AUTHORIZED',1) ON CONFLICT DO NOTHING",
      [x.id, identity],
    )
    await db.query(
      "INSERT INTO reader.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref) VALUES($1,$2,$3,$4,'VALID','fixture','fixture') ON CONFLICT DO NOTHING",
      [x.id, identity, h(22), Buffer.alloc(65, 1)],
    )
    await db.query(
      "INSERT INTO reader.event_occurrences SELECT $1,0,context_id,event_id,id,'VALID',true FROM reader.event_signatures WHERE context_id=$2 AND event_id=$3",
      [p.id, x.id, identity],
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
  await t.test(
    'Scoped subscription, concurrent claims, fenced expiry, idempotent ACK, ten failures and replay',
    async () => {
      const appId = '0x' + h(1).toString('hex')
      const spec = { name: 'GPU jobs', appId, start: { mode: 'earliest' } }
      const sub = await createSubscription(db, x.id, {
        ...spec,
        streamIds: ['0x' + h(2).toString('hex')],
        producerEpochs: ['0'],
      })
      const other = await createSubscription(db, x.id, {
        ...spec,
        producerEpochs: ['9'],
      })
      const claim = (subscription = sub) =>
        claimHeads(db, x.id, subscription, randomUUID(), 4)
      assert.deepEqual(await claim(other), [])
      await assert.rejects(
        createSubscription(db, x.id, { ...spec, producerEpochs: ['0', '0'] }),
      )
      const availability = (state) =>
        db.query(
          `UPDATE reader.publication_contents pc SET availability=$2 FROM reader.publications pub
         WHERE pub.id=pc.publication_id AND pub.context_id=$1 AND pub.block_hash=$3`,
          [x.id, state, h(11)],
        )
      await availability('CORRUPT')
      assert.deepEqual(await claim(), [])
      await project(0, 0, 1)
      await availability('AVAILABLE')
      assert.deepEqual(await claim(), [])
      await project(3, 3, null)
      const claims = (
        await Promise.all(Array.from({ length: 8 }, () => claim()))
      ).flat()
      assert.equal(claims.length, 1)
      const first = claims[0],
        firstId = first.deliveryId
      assert.equal(first.event.sequence, '1')
      assert.equal(first.eligibility.occurrence.chainState, 'FINALIZED')
      const ack = (d) =>
        acknowledge(db, x.id, sub, d.deliveryId, {
          leaseToken: d.leaseToken,
          localCommitId: 'sqlite-001',
        })
      // Move both timestamps by the same offset to exercise real DB expiry without waiting 30 s.
      await owner.query(
        "UPDATE reader.delivery_leases SET issued_at=issued_at-interval '1 minute',expires_at=expires_at-interval '1 minute' WHERE delivery_id=$1",
        [firstId],
      )
      await assert.rejects(ack(first), /LEASE_STALE/)
      const expiredPoll = await claim()
      async function ready(id) {
        await owner.query(
          "UPDATE reader.deliveries SET next_attempt_at=clock_timestamp() WHERE id=$1 AND state='RETRY'",
          [id],
        )
      }
      await ready(firstId)
      // Expiration may draw a zero jitter and reclaim in the same poll.
      const [retry] = expiredPoll.length ? expiredPoll : await claim()
      if (!retry) throw new Error('Expected expired lease to be retried')
      assert.equal(retry.deliveryId, firstId)
      assert.notEqual(retry.leaseToken, first.leaseToken)
      assert.equal(retry.attemptNumber, 2)
      await assert.rejects(ack(first), /LEASE_STALE/)
      const applied = await ack(retry)
      assert.equal(applied.laneCursor.sequence, '1')
      assert.deepEqual(await ack(retry), {
        ...applied,
        result: 'ALREADY_ACKNOWLEDGED',
      })
      let [item] = await claim()
      const id = item.deliveryId
      for (let attempt = 1; attempt <= 10; attempt++) {
        assert.equal(item.attemptNumber, attempt)
        assert.equal(item.event.sequence, '2')
        const outcome = await rejectDelivery(db, x.id, sub, id, {
          leaseToken: item.leaseToken,
          reasonCode: 'TRANSIENT_HANDLER_ERROR',
        })
        assert.equal(outcome.state, attempt === 10 ? 'DLQ' : 'RETRY')
        if (attempt < 10) {
          await ready(id)
          ;[item] = await claim()
        }
      }
      assert.deepEqual(await claim(), [])
      const cursor = () =>
        db.query(
          'SELECT last_acked_sequence FROM reader.subscription_lane_cursors WHERE subscription_id=$1',
          [sub],
        )
      assert.equal((await cursor()).rows[0].last_acked_sequence, '1')
      await replayDelivery(
        db,
        x.id,
        sub,
        id,
        randomUUID(),
        'Corrected demo handler',
      )
      const [replay] = await claim()
      assert.equal(replay.eventId, item.eventId)
      assert.equal(replay.replayGeneration, 1)
      assert.equal(replay.attemptNumber, 1)
      assert.deepEqual(replay.event, item.event)
      await ack(replay)
      assert.equal((await cursor()).rows[0].last_acked_sequence, '2')
      assert.equal((await claim())[0].event.sequence, '3')
      assert.equal(
        (
          await db.query(
            'SELECT count(*) FROM reader.delivery_failures WHERE delivery_id=$1',
            [id],
          )
        ).rows[0].count,
        '10',
      )
    },
  )

  await t.test(
    'HTTP poll and ACK require both current grants for this subscription',
    async (t) => {
      await migrateStore(owner, 'control')
      const auth = new pg.Pool({ user: 'bb_test_intake_auth' })
      const appId = '0x' + h(1).toString('hex'),
        spec = { name: 'HTTP integration', appId, start: { mode: 'earliest' } }
      const sub = await createSubscription(db, x.id, spec)
      const unrelated = await createSubscription(db, x.id, spec)
      const principal = randomUUID(),
        secret = randomBytes(32)
      await owner.query(
        "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1::uuid,$1::uuid::text,$1::uuid::text,'delivery test','unused','{}','operator','ACTIVE')",
        [principal],
      )
      await owner.query(
        "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$1,'test','local-demo')",
        [principal, createHash('sha256').update(secret).digest()],
      )
      const grant = (action) =>
        owner.query('INSERT INTO control.delivery_grants VALUES($1,$2,$3,$4)', [
          principal,
          h(1),
          sub,
          action,
        ])
      const api = deliveryServer(db, auth, x.id, appId)
      const base = await api.listen({ host: '127.0.0.1', port: 0 })
      t.after(async () => {
        await api.close()
        await auth.end()
      })
      const apiKey = formatApiKey(principal, secret),
        eventPath = base + '/v1/events/0x' + h(1).toString('hex')
      const get = (url) =>
        globalThis.fetch(url, {
          headers: { authorization: 'Bearer ' + apiKey },
        })
      assert.equal((await get(eventPath)).status, 403)
      await owner.query(
        "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,0,2)",
        [principal, h(1), a],
      )
      const metadata = await get(eventPath)
      assert.equal(metadata.status, 200)
      const event = await metadata.json()
      assert.equal(event.eventId, '0x' + h(1).toString('hex'))
      assert.equal(event.verification, 'VALID')
      assert.equal(event.metadata.sequence, '1')
      assert.equal(event.signatureEvidenceCount, '1')
      assert(event.occurrences.length > 0)
      assert(!Object.hasOwn(event, 'payload'))
      assert(!Object.hasOwn(event, 'signature'))
      assert.equal((await get(eventPath + '/content')).status, 403)
      await owner.query(
        "INSERT INTO control.principal_grants VALUES($1,$2,'payload:read',$3,0,2)",
        [principal, h(1), a],
      )
      const raw = await (await get(eventPath + '/content')).json()
      assert.equal(raw.signature, '0x' + '01'.repeat(65))
      assert.equal(raw.payload, '0x')
      assert.equal(
        (
          await get(
            eventPath + '/content?signatureHash=0x' + h(128).toString('hex'),
          )
        ).status,
        404,
      )
      await owner.query(
        "UPDATE control.principal_grants SET producer_epoch=1 WHERE principal_id=$1 AND action='events:read'",
        [principal],
      )
      assert.equal((await get(eventPath)).status, 404)
      async function post(suffix, body, subscription = sub) {
        const r = await globalThis.fetch(
          base + '/v1/subscriptions/' + subscription + '/deliveries/' + suffix,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              authorization: 'Bearer ' + formatApiKey(principal, secret),
            },
            body: JSON.stringify(body),
          },
        )
        return { status: r.status, body: await r.json() }
      }
      const query = { consumerId: randomUUID(), limit: 1 }
      await grant('deliveries:consume')
      assert.equal((await post('poll', query)).status, 403)
      await grant('payload:read')
      assert.equal((await post('poll', query, unrelated)).status, 403)
      const { body, status } = await post('poll', query)
      assert.equal(status, 200)
      const [item] = body.deliveries
      assert.equal(item.event.sequence, '1')
      const empty = await post('poll', { ...query, waitMs: 40 })
      assert.deepEqual(empty.body.deliveries, [])
      const path = item.deliveryId + '/ack',
        ackBody = {
          leaseToken: item.leaseToken,
          localCommitId: 'test-local-commit',
        }
      assert.equal(
        (await post(path, { ...ackBody, sequence: '2' })).status,
        400,
      )
      assert.equal((await post(path, ackBody)).body.result, 'ACKNOWLEDGED')
      assert.equal(
        (await post(path, ackBody)).body.result,
        'ALREADY_ACKNOWLEDGED',
      )
      await owner.query(
        'UPDATE control.api_keys SET revoked_at=clock_timestamp() WHERE key_id=$1',
        [principal],
      )
      assert.equal((await post(path, ackBody)).status, 401)
    },
  )
  await t.test(
    'DLQ metadata snapshots stay bound to the subscription and remain stable across replay',
    async (t) => {
      const appId = '0x' + h(1).toString('hex')
      const spec = {
        name: 'DLQ snapshot probe',
        appId,
        start: { mode: 'earliest' },
      }
      const sub = await createSubscription(db, x.id, spec)
      const other = await createSubscription(db, x.id, spec)
      const secondLane = (
        await db.query(
          'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,0,$4) RETURNING id',
          [x.id, h(22), a, h(6)],
        )
      ).rows[0].id
      await occurrence(1, 40, true, secondLane, h(42))
      while (await projectNext(db, x.id)) {
        /* Drain the fixture's projection queue. */
      }
      const consumer = randomUUID()
      let claimed
      for (let i = 1; i <= 10; i++) {
        claimed = await claimHeads(db, x.id, sub, consumer, 2)
        assert.equal(claimed.length, 2)
        for (const d of claimed) {
          assert.equal(d.attemptNumber, i)
          const result = await rejectDelivery(db, x.id, sub, d.deliveryId, {
            leaseToken: d.leaseToken,
            reasonCode: 'LOCAL_STORAGE_ERROR',
          })
          assert.equal(result.state, i === 10 ? 'DLQ' : 'RETRY')
        }
        await owner.query(
          "UPDATE reader.deliveries SET next_attempt_at=clock_timestamp() WHERE subscription_id=$1 AND state='RETRY'",
          [sub],
        )
      }
      const auth = new pg.Pool({ user: 'bb_test_intake_auth' })
      const principal = randomUUID(),
        secret = randomBytes(32)
      await owner.query(
        "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1::uuid,$1::uuid::text,$1::uuid::text,'read DLQ','unused','{}','viewer','ACTIVE')",
        [principal],
      )
      await owner.query(
        "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$1,'DLQ','local-demo')",
        [principal, createHash('sha256').update(secret).digest()],
      )
      const api = deliveryServer(db, auth, x.id, appId)
      t.after(async () => {
        await api.close()
        await auth.end()
      })
      const grant = (id) =>
        owner.query(
          "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:read')",
          [principal, h(1), id],
        )
      const read = (id = sub, query = 'appId=' + appId + '&limit=1') =>
        api.inject({
          method: 'GET',
          url: '/v1/subscriptions/' + id + '/dlq?' + query,
          headers: {
            authorization: 'Bearer ' + formatApiKey(principal, secret),
          },
        })
      assert.equal((await read()).statusCode, 403)
      await grant(sub)
      const response = await read()
      assert.equal(response.statusCode, 200, response.body)
      const first = response.json(),
        cursor = 'cursor=' + first.nextCursor
      assert.equal(first.totalMatched, '2')
      assert.equal(first.hasMore, true)
      assert.deepEqual(
        Object.keys(first.items[0]).sort(),
        [
          'appId',
          'chainId',
          'deliveryId',
          'eventId',
          'laneId',
          'openedAt',
          'reasonCode',
          'replayGeneration',
          'sequence',
          'subscriptionId',
          'totalAttempts',
        ].sort(),
      )
      assert.equal(first.items[0].totalAttempts, '10')
      assert.equal(first.items[0].reasonCode, 'LOCAL_STORAGE_ERROR')
      const match = first.items[0]
      const filter = new URLSearchParams({
        appId,
        eventId: match.eventId,
        laneId: match.laneId,
        sequenceFrom: '1',
        sequenceTo: '1',
      })
      const narrowed = (await read(sub, filter.toString())).json()
      assert.deepEqual(narrowed.items, [match])
      filter.set('sequenceFrom', '9007199254740993')
      assert.equal((await read(sub, filter.toString())).statusCode, 400)
      filter.delete('sequenceTo')
      assert.equal(
        (await read(sub, filter.toString())).json().totalMatched,
        '0',
      )
      assert.equal((await read(other, cursor)).statusCode, 403)
      await grant(other)
      assert.equal(
        (await read(other, cursor)).json().error.code,
        'CURSOR_CONTEXT_MISMATCH',
      )
      assert.equal(
        (await read(sub, 'includePayload=true&appId=' + appId)).json().error
          .code,
        'UNSUPPORTED_FILTER',
      )
      await checkReplayWorker({
        db,
        owner,
        ctx: x.id,
        appId,
        sub,
        principal,
        claimed,
      })
      assert.equal((await read()).json().totalMatched, '0')
      const second = (await read(sub, cursor)).json()
      assert.equal(second.snapshot.id, first.snapshot.id)
      assert.equal(second.totalMatched, '2')
      assert.equal(second.items[0].replayGeneration, 0)
      assert.notEqual(first.items[0].deliveryId, second.items[0].deliveryId)
      assert.equal(second.hasMore, false)
      await owner.query(
        'DELETE FROM control.delivery_grants WHERE principal_id=$1 AND subscription_id=$2',
        [principal, sub],
      )
      assert.equal((await read(sub, cursor)).statusCode, 403)
    },
  )
})
