import { qualifyReplayCli } from './ops-replay.mjs'
import { qualifyDeliveryReplay } from './delivery-replay.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { claimHeads } from '../../reader/dist/delivery-claims.js'
import { expireLeases, rejectDelivery } from '../../reader/dist/delivery-outcomes.js'
import { Buffer } from 'node:buffer'
import { tmpdir } from 'node:os'
import { ConsumerStore, migrateConsumer, openConsumer } from '../../demo-consumer/dist/index.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { recordPosition } from '@blobbus/db/positions'
import { inTransaction } from '@blobbus/db/transaction'
import { notificationFrames } from '@blobbus/config/notification'
import { projectNext } from '../../reader/dist/projections.js'
import {
  hashCheckpoint,
  hashPayload,
} from '../../../packages/protocol/dist/index.js'
import {
  manifest,
  envelope,
  signer,
} from '../../demo-producer/test/support.mjs'
const hex = (s) => Buffer.from(s.slice(2), 'hex')

export async function checkLane({
  course, account,
  t, db,
  admin,
  ctx,
  keyId,
  upstream,
  bearer,
  view,
  owner,
  base,
  known,
  retain,
  evidence,
}) {
  const lane = (
    await db.query(
      'SELECT l.id,l.lane_id FROM reader.event_contents e JOIN reader.lanes l ON l.id=e.lane_pk WHERE e.context_id=$1 AND e.event_id=$2',
      [ctx, hex(known.id)],
    )
  ).rows[0]
  const id = '0x' + lane.lane_id.toString('hex')
  const url = '/v1/lanes/' + id
  const get = async () => {
    const response = await globalThis.fetch(upstream + url, {
      headers: { authorization: 'Bearer ' + bearer },
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  const position = (sequence, event) =>
    inTransaction(db, (c) =>
      recordPosition(
        c,
        'reader',
        ctx,
        lane.id,
        sequence,
        hex(event.id),
        'lane-ui-fixture',
      ),
    )
  await position('1', known)
  const hiddenClass = 1
  const second = await retain(
    db,
    ctx,
    hex(envelope.payload),
    2,
    known.id,
    hiddenClass,
  )
  const third = await retain(db, ctx, hex(envelope.payload), 3, second.id)
  await position('3', third)
  const pub = (
    await db.query(
      `SELECT p.id FROM reader.publications p JOIN reader.chain_blocks b USING(chain_id,block_hash)
     WHERE p.context_id=$1 AND p.transport='CALLDATA' AND b.canonical AND b.finalized LIMIT 1`,
      [ctx],
    )
  ).rows[0].id
  await db.query(
    "UPDATE reader.publication_contents SET availability='AVAILABLE',structure_status='VALID' WHERE publication_id=$1",
    [pub],
  )
  await db.query(
    `INSERT INTO reader.event_occurrences SELECT $1,240,$2,event_id,id,'VALID',true FROM reader.event_signatures
     WHERE context_id=$2 AND event_id=$3 AND crypto_result='VALID'`,
    [pub, ctx, hex(third.id)],
  )
  assert.deepEqual((await get()).projection, { state: 'PENDING' })
  const projectionStream = await globalThis.fetch(upstream + '/v1/notifications?appId=' + manifest.appId, {
    headers: { accept: 'text/event-stream', authorization: 'Bearer ' + bearer },
    signal: globalThis.AbortSignal.timeout(10000),
  })
  assert.equal(projectionStream.status, 200)
  const frames = notificationFrames(projectionStream.body)
  try {
    while (await projectNext(db, ctx)) {
      /* Drain the test reader's known dirty lanes. */
    }
    const observed = new Set()
    for await (const hint of frames) {
      if (hint?.data.laneId === id) observed.add(hint.kind)
      if (observed.has('lane_blocked') && observed.has('delivery_ready')) break
    }
    assert.deepEqual(observed, new Set(['lane_blocked', 'delivery_ready']))
  } finally {
    await frames.return()
  }
  const matches = async state => {
    const response = await globalThis.fetch(upstream+'/v1/lanes?appId='+manifest.appId+'&laneId='+id+'&state='+state, {
      headers: {authorization:'Bearer '+bearer},
    })
    assert.equal(response.status,200)
    return (await response.json()).items
  }
  const gap = await get()
  assert.equal((await matches('GAP'))[0].projection.firstGap,'2')
  assert.deepEqual(gap.projection, {
    state: 'CURRENT',
    observed: { sequence: '1', eventId: known.id },
    finalized: { sequence: '1', eventId: known.id },
    firstGap: '2',
  })
  assert.equal(gap.latestSatisfiedCheckpoint, undefined)

  const checkpoint = {
    protocolVersion: 1,
    appId: manifest.appId,
    streamId: envelope.streamId,
    producer: envelope.producer,
    producerEpoch: BigInt(envelope.producerEpoch),
    lastSequence: 1n,
    lastEventId: known.id,
    issuedAtMs: 1000n,
  }
  const cpId = hashCheckpoint(manifest.domain, checkpoint)
  const emptyCheckpoint = {
    ...checkpoint,
    lastSequence: 0n,
    lastEventId: envelope.previousEventId,
    issuedAtMs: 2000n,
  }
  for (const statement of [checkpoint, emptyCheckpoint]) {
    const digest = hashCheckpoint(manifest.domain, statement)
    const signature = await signer.sign({ hash: digest })
    await db.query(
      'INSERT INTO reader.checkpoint_contents VALUES($1,$2,$3,$4,$5,$6,true,1)',
      [
        ctx,
        hex(digest),
        lane.id,
        statement.lastSequence,
        hex(statement.lastEventId),
        statement.issuedAtMs,
      ],
    )
    const logIndex = statement === checkpoint ? 8 : 9
    const checkpointPub = (
      await db.query(
        `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,
         transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
       SELECT context_id,chain_id,block_hash,$2,$3,$3,'CHECKPOINT',publisher,'{}','','{}',true,true
       FROM reader.publications WHERE id=$1 RETURNING id`,
        [pub, hex(digest), logIndex],
      )
    ).rows[0].id
    await db.query(
      'INSERT INTO reader.checkpoint_occurrences VALUES($1,$2,$3,$4)',
      [checkpointPub, ctx, hex(digest), hex(signature)],
    )
  }
  const subs = (
    await db.query(
      "INSERT INTO reader.subscriptions(context_id,name) VALUES($1,'visible'),($1,'private') RETURNING id",
      [ctx],
    )
  ).rows
  for (const sub of subs)
    await db.query(
      'INSERT INTO reader.subscription_lane_cursors(subscription_id,context_id,lane_pk) VALUES($1,$2,$3)',
      [sub.id, ctx, lane.id],
    )
  await admin.query(
    "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:read')",
    [keyId, hex(manifest.appId), subs[0].id],
  )
  const checked = await get()
  assert.deepEqual(checked.latestSatisfiedCheckpoint, {
    checkpointId: cpId,
    lastSequence: '1',
  })
  assert.deepEqual(checked.subscriptionCursors, [
    { subscriptionId: subs[0].id, lastAckedSequence: '0', revision: '1' },
  ])
  assert.deepEqual(
    (await (await view.request.get(base + '/bff' + url)).json())
      .subscriptionCursors,
    [],
  )
  assert.deepEqual(
    (await (await owner.request.get(base + '/bff' + url)).json())
      .subscriptionCursors,
    checked.subscriptionCursors,
  )
  const queueUrl = base + '/bff/v1/subscriptions/' + subs[0].id + '/dlq'
  assert.equal((await view.request.get(queueUrl)).status(), 403)
  assert.equal(
    (
      await owner.request.get(
        base + '/bff/v1/subscriptions/' + subs[1].id + '/dlq',
      )
    ).status(),
    403,
  )
  await owner.goto(base + '/events/lane/' + id)
  await owner.getByRole('link', { name: 'Открыть DLQ подписки' }).click()
  await owner.getByText('По выбранным условиям доставок в DLQ нет.').waitFor()
  const dlqSub = (
    await db.query(
      "INSERT INTO reader.subscriptions(context_id,name) VALUES($1,'DLQ browser') RETURNING id",
      [ctx],
    )
  ).rows[0].id
  await admin.query(
    "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:read')",
    [keyId, hex(manifest.appId), dlqSub],
  )
  await owner
    .getByRole('textbox', { name: 'Идентификатор подписки' })
    .fill(dlqSub)
  await owner.getByRole('button', { name: 'Открыть подписку' }).click()
  await owner.waitForURL(base + '/deliveries/' + dlqSub)
  await owner.getByText('По выбранным условиям доставок в DLQ нет.').waitFor()
  const temp = await mkdtemp(join(tmpdir(),'bb-dlq-consumer-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const sqlite=join(temp,'consumer.sqlite')
  migrateConsumer(sqlite)
  let failed
  for (let attempt = 1; attempt <= 10; attempt++) {
    const [delivery] = await claimHeads(db, ctx, dlqSub, randomUUID(), 1)
    assert.equal(delivery.eventId, known.id)
    assert.equal(delivery.attemptNumber, attempt)
    if (attempt===1) {
      const local=new ConsumerStore(openConsumer(sqlite),dlqSub,manifest)
      try {assert.equal(await local.apply(delivery),'APPLIED')} finally {local.db.close()}
      // Simulate a lost ACK by letting the original lease expire after the local commit.
      await admin.query("UPDATE reader.delivery_leases SET issued_at=issued_at-interval '1 minute',expires_at=expires_at-interval '1 minute' WHERE delivery_id=$1",[delivery.deliveryId])
      await inTransaction(db,c=>expireLeases(c,dlqSub,1))
      await admin.query("UPDATE reader.deliveries SET next_attempt_at=clock_timestamp() WHERE id=$1",[delivery.deliveryId])
      continue
    }
    failed = await rejectDelivery(db, ctx, dlqSub, delivery.deliveryId, {
      leaseToken: delivery.leaseToken,
      reasonCode: 'LOCAL_STORAGE_ERROR',
    })
    if (attempt < 10)
      await admin.query(
        'UPDATE reader.deliveries SET next_attempt_at=clock_timestamp() WHERE id=$1',
        [delivery.deliveryId],
      )
  }
  assert.equal(failed.state, 'DLQ')
  await owner.getByRole('button', { name: 'Обновить список' }).click()
  await owner
    .getByRole('heading', { name: 'Ошибка локального хранилища' })
    .waitFor()
  assert.equal(
    (
      await (
        await owner.request.get(
          base + '/bff/v1/subscriptions/' + dlqSub + '/dlq',
        )
      ).json()
    ).items[0].totalAttempts,
    '10',
  )
  if (evidence)
    await owner.screenshot({ path: join(evidence, 'delivery-dlq.png'), fullPage: true })

  const filterField = owner.getByRole('textbox', {
    name: 'Фильтр по идентификатору потока',
  })
  await filterField.fill('0x' + 'ff'.repeat(32))
  await owner.getByRole('button', { name: 'Обновить список' }).click()
  await owner.getByText('По выбранным условиям доставок в DLQ нет.').waitFor()
  await filterField.fill(id)
  await owner.getByRole('button', { name: 'Обновить список' }).click()
  await owner
    .getByRole('heading', { name: 'Ошибка локального хранилища' })
    .waitFor()
  await admin.query(
    'DELETE FROM control.delivery_grants WHERE principal_id=$1 AND subscription_id=$2',
    [keyId, dlqSub],
  )
  await owner.getByRole('button', { name: 'Обновить список' }).click()
  await owner
    .getByRole('heading', { name: 'Ошибка локального хранилища' })
    .waitFor({ state: 'hidden' })
  await admin.query(
    "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:read')",
    [keyId, hex(manifest.appId), dlqSub],
  )
  await owner.getByRole('button', { name: 'Обновить список' }).click()
  await owner
    .getByRole('heading', { name: 'Ошибка локального хранилища' })
    .waitFor()
  const replayItem = (
    await (
      await owner.request.get(base + '/bff/v1/subscriptions/' + dlqSub + '/dlq')
    ).json()
  ).items[0]
  await qualifyDeliveryReplay({
    owner,
    view,
    db,
    base,
    ctx,
    subscription: dlqSub,
    item: replayItem,
    evidence,
    sqlite,
    manifest,
  })
  await qualifyReplayCli({db,admin,ctx,subscription:subs[0].id,base,account,temp,view,keyId,appId:hex(manifest.appId),evidence})
  await admin.query(
    'DELETE FROM control.delivery_grants WHERE principal_id=$1 AND subscription_id=$2',
    [keyId, dlqSub],
  )
  await view.goto(base + '/events/' + known.id)
  await view
    .getByRole('link', { name: 'Непрерывные позиции и конфликты lane' })
    .click()
  await view.getByText('Первый пропуск', { exact: true }).waitFor()
  await course.step('SC-020','viewer',view.getByText('Первый пропуск',{exact:true}),'Позиции и первый пропуск показаны в границах выбранного потока.',{laneId:id})
  await view
    .getByRole('link', { name: 'Полнота подтверждена до позиции 1' })
    .click()
  await view
    .getByRole('heading', {
      name: 'Полнота подтверждена до подписанной позиции',
    })
    .waitFor()
  await view.goBack()

  await position('2', second)
  const block = Buffer.alloc(32, 43)
  await db.query(
    `INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized)
    SELECT chain_id,$2,43,block_hash,105,'lane-ui-fixture',true,false FROM reader.publications WHERE id=$1`,
    [pub, block],
  )
  const inclusion = (
    await db.query(
      `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,
    transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    SELECT context_id,chain_id,$2,$3,0,0,'CALLDATA',publisher,'{}','','{}',true,true FROM reader.publications WHERE id=$1 RETURNING id`,
      [pub, block, hex(second.id)],
    )
  ).rows[0].id
  await db.query(
    "INSERT INTO reader.publication_contents(publication_id,availability,structure_status) VALUES($1,'AVAILABLE','VALID')",
    [inclusion],
  )
  await db.query(
    `INSERT INTO reader.event_occurrences SELECT $1,0,$2,event_id,id,'VALID',true FROM reader.event_signatures
    WHERE context_id=$2 AND event_id=$3 AND crypto_result='VALID'`,
    [inclusion, ctx, hex(second.id)],
  )
  await projectNext(db, ctx)
  const provisional = await get()
  assert.deepEqual(await matches('GAP'),[])
  assert.deepEqual(provisional.projection, {
    state: 'CURRENT',
    observed: { sequence: '3', eventId: third.id },
    finalized: { sequence: '1', eventId: known.id },
  })
  await db.query(
    'UPDATE reader.chain_blocks SET canonical=false WHERE chain_id=$1 AND block_hash=$2',
    [manifest.domain.chainId, block],
  )
  assert.equal((await get()).projection.state, 'PENDING')
  await projectNext(db, ctx)
  const orphaned = await get()
  assert.deepEqual(orphaned.projection, gap.projection)
  await db.query(
    'UPDATE reader.chain_blocks SET canonical=true,finalized=true WHERE chain_id=$1 AND block_hash=$2',
    [manifest.domain.chainId, block],
  )
  await projectNext(db, ctx)
  assert.deepEqual((await get()).projection.finalized, {
    sequence: '3',
    eventId: third.id,
  })

  const competing = await retain(
    db,
    ctx,
    Buffer.from('invalid business schema'),
    3,
    second.id,
    hiddenClass,
  )
  assert(await position('3', competing))
  const restricted = await get()
  assert.equal(restricted.conflictAt, '3')
  assert.equal(restricted.projection.state, 'PENDING')
  assert.deepEqual(restricted.conflicts[0].candidates, [
    {
      eventId: third.id,
      signatureHash: hashPayload(hex(third.sig)),
      sequence: '3',
    },
  ])
  assert(!JSON.stringify(restricted).includes(competing.id))
  await projectNext(db, ctx)
  const blocked = await get()
  assert.deepEqual(blocked.projection.finalized, { sequence: '2' })
  assert.deepEqual(blocked.subscriptionCursors, checked.subscriptionCursors)
  const foreign = (
    await db.query(
      'SELECT lane_id FROM reader.lanes WHERE context_id=$1 AND producer<>$2 LIMIT 1',
      [ctx, hex(envelope.producer)],
    )
  ).rows[0].lane_id
  for (const hidden of [
    '0x' + foreign.toString('hex'),
    '0x' + '00'.repeat(32),
  ]) {
    const denied = await view.request.get(base + '/bff/v1/lanes/' + hidden)
    assert.equal(denied.status(), 404)
    assert.equal((await denied.json()).error.code, 'READER_LANE_NOT_FOUND')
  }
  await admin.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
    [
      keyId,
      hex(manifest.appId),
      hex(envelope.producer),
      envelope.producerEpoch,
      hiddenClass,
    ],
  )
  const full = await get()
  assert.deepEqual(
    full.conflicts[0].candidates.map((v) => v.eventId).sort(),
    [third.id, competing.id].sort(),
  )
  assert(!JSON.stringify(full).includes(competing.sig))
  await view.getByRole('button', { name: 'Обновить' }).click()
  await view.getByText('Разные события на одной позиции').waitFor()
  await view.getByText('Свидетельства конфликта', { exact: true }).click()
  for (const event of [third, competing])
    await view.getByRole('link', { name: event.id, exact: true }).waitFor()
  assert(
    await view.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  )
  if (evidence) {
    await view
      .locator('section')
      .filter({
        has: view.getByRole('heading', {
          name: 'Конфликты подписанных событий',
        }),
      })
      .screenshot({ path: join(evidence, 'lane-conflict.png') })
  }
  await course.step('SC-025','viewer',view.getByRole('heading',{name:'Конфликты подписанных событий'}),'Две подписанные версии одной позиции остановили продвижение потока.',{laneId:id,candidateIds:[third.id,competing.id]})
  for (const candidate of [third, competing]) {
    const detail = view.waitForResponse(
      (r) => r.url() === base + '/bff/v1/events/' + candidate.id,
    )
    await view.getByRole('link', { name: candidate.id, exact: true }).click()
    const record = await (await detail).json()
    assert.equal(record.verification, 'CONFLICT')
    assert.equal(
      record.schemaResult,
      candidate === competing ? 'INVALID' : 'VALID',
    )
    await view.getByRole('heading', { name: 'Карточка события' }).waitFor()
    await view.goBack()
    const link = view.getByRole('link', { name: candidate.id, exact: true })
    await view
      .getByRole('heading', { name: 'Разные события на одной позиции' })
      .waitFor()
    if (!(await link.isVisible()))
      await view.getByText('Свидетельства конфликта', { exact: true }).click()
  }
  // Seven signed variants at one position produce 21 distinct pairs.
  for (let n = 0; n < 5; n++) {
    const variant = await retain(
      db,
      ctx,
      Buffer.from('conflict variant ' + n),
      3,
      second.id,
    )
    assert(await position('3', variant))
  }
  const extra = (
    await db.query(
      "INSERT INTO reader.subscriptions(context_id,name) SELECT $1,'cursor-'||n FROM generate_series(1,20) n RETURNING id",
      [ctx],
    )
  ).rows.map((row) => row.id)
  await db.query(
    'INSERT INTO reader.subscription_lane_cursors(subscription_id,context_id,lane_pk) SELECT unnest($1::uuid[]),$2,$3',
    [extra, ctx, lane.id],
  )
  await admin.query(
    "INSERT INTO control.delivery_grants SELECT $1,$2,unnest($3::uuid[]),'deliveries:read'",
    [keyId, hex(manifest.appId), extra],
  )
  const bounded = await get()
  assert.equal(bounded.conflicts.length, 20)
  assert(bounded.conflictsTruncated)
  assert.equal(bounded.subscriptionCursors.length, 20)
  assert(bounded.subscriptionCursorsTruncated)
  if (evidence) {
    await writeFile(
      join(evidence, 'lane-read.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM',
          checkedAt: new Date().toISOString(),
          laneId: id,
          observed: gap.projection.observed.sequence,
          finalized: gap.projection.finalized.sequence,
          firstGap: gap.projection.firstGap,
          observedAfterGapFilled: provisional.projection.observed.sequence,
          finalizedBeforeFinality: provisional.projection.finalized.sequence,
          observedAfterReorg: orphaned.projection.observed.sequence,
          blockedFinalizedPrefix: blocked.projection.finalized.sequence,
          checkpointId: cpId,
          checkpointSequence: checked.latestSatisfiedCheckpoint.lastSequence,
          conflictAt: full.conflictAt,
          conflictKind: full.conflicts[0].kind,
          restrictedCandidates: restricted.conflicts[0].candidates.length,
          authorizedCandidates: full.conflicts[0].candidates.length,
          remoteAck: checked.subscriptionCursors[0].lastAckedSequence,
          conflictDetailLinksChecked: 2,
          conflictReferencesReturned: bounded.conflicts.length,
          subscriptionReferencesReturned: bounded.subscriptionCursors.length,
          conflictReferencesTruncated: bounded.conflictsTruncated,
          subscriptionReferencesTruncated: bounded.subscriptionCursorsTruncated,
          viewportWidth: 360,
        },
        null,
        2,
      ) + '\n',
    )
  }
  await admin.query(
    "DELETE FROM control.principal_grants WHERE principal_id=$1 AND service_class=$2 AND action='events:read'",
    [keyId, hiddenClass],
  )
  await admin.query(
    'DELETE FROM control.delivery_grants WHERE principal_id=$1 AND subscription_id=ANY($2::uuid[])',
    [keyId, [subs[0].id, ...extra]],
  )
  assert.deepEqual((await get()).subscriptionCursors, [])
}
