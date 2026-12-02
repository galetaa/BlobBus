import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ConsumerStore, openConsumer } from '../../demo-consumer/dist/index.js'
import { claimHeads } from '../../reader/dist/delivery-claims.js'
import { acknowledge } from '../../reader/dist/delivery-outcomes.js'

export async function qualifyDeliveryReplay({
  owner,
  view,
  db,
  base,
  ctx,
  subscription,
  item,
  evidence,
  sqlite,
  manifest,
}) {
  const endpoint =
    '/bff/v1/subscriptions/' +
    subscription +
    '/dlq/' +
    item.deliveryId +
    '/replays'
  const info = async (p) =>
    (await p.request.get(base + '/bff/v1/auth/session')).json()
  const a = await info(owner),
    v = await info(view)
  const reason = 'Исправлено локальное хранилище'
  const post = (page, token, data, key = randomUUID()) =>
    page.request.post(base + endpoint, {
      headers: { origin: base, 'x-csrf-token': token, 'idempotency-key': key },
      data,
    })
  assert.equal((await post(view, v.csrfToken, { reason })).status(), 403)
  assert.equal((await post(owner, '', { reason })).status(), 403)
  assert.equal(
    (await post(owner, a.csrfToken, { reason, sequence: '2' })).status(),
    400,
  )
  await owner.getByRole('button', { name: 'Повторить доставку' }).click()
  await owner.getByLabel('Причина повтора').fill(reason)
  let lost, key
  await owner.route(
    '**' + endpoint,
    async (route) => {
      key = route.request().headers()['idempotency-key']
      const response = await route.fetch()
      assert.equal(response.status(), 202, await response.text())
      lost = await response.json()
      assert.equal(lost.status, 'PENDING')
      await route.abort('failed')
    },
    { times: 1 },
  )
  await owner.getByRole('button', { name: 'Подтвердить повтор' }).click()
  await owner.getByText('Ответ потерян. Повторите исходную команду, чтобы узнать результат.', { exact: true }).waitFor()
  await owner.reload()
  const resumed = owner.waitForResponse(
    (r) => r.url().endsWith(endpoint) && r.request().method() === 'POST',
  )
  await owner
    .getByRole('button', { name: 'Проверить исходную команду' })
    .click()
  const response = await resumed
  assert([200, 202].includes(response.status()), await response.text())
  assert.equal(response.request().headers()['idempotency-key'], key)
  assert.deepEqual(response.request().postDataJSON(), { reason })
  assert.equal((await response.json()).operationId, lost.operationId)
  await owner.getByText('Открыто поколение 1.', { exact: false }).waitFor()
  assert.equal(
    (
      await post(owner, a.csrfToken, { reason: 'Изменённая команда' }, key)
    ).status(),
    409,
  )
  assert.equal((await post(owner,a.csrfToken,{reason,expectedGeneration:0},key)).status(),409)
  const receipt = await post(owner, a.csrfToken, { reason }, key)
  assert.equal(receipt.status(), 200)
  const result = await receipt.json()
  assert.equal(result.eventId, item.eventId)
  assert.equal(result.laneId, item.laneId)
  assert.equal(result.sequence, item.sequence)
  assert.equal(result.previousGeneration, 0)
  assert.equal(result.result.replayGeneration, 1)
  const state = await db.query(
    'SELECT last_acked_sequence FROM reader.subscription_lane_cursors WHERE subscription_id=$1',
    [subscription],
  )
  assert.equal(state.rows[0].last_acked_sequence, '0')
  assert.equal((await view.request.get(base + lost.statusUrl)).status(), 403)
  const [again] = await claimHeads(db, ctx, subscription, randomUUID(), 1)
  assert.equal(again.deliveryId, item.deliveryId)
  assert.equal(again.eventId, item.eventId)
  assert.equal(again.replayGeneration, 1)
  assert.equal(again.attemptNumber, 1)
  const consumer = new ConsumerStore(
    openConsumer(sqlite),
    subscription,
    manifest,
  )
  let appliedCursor
  try {
    assert.equal(await consumer.apply(again), 'DUPLICATE')
    assert.equal(
      consumer.db.prepare('SELECT count(*) AS n FROM jobs').get().n,
      1,
    )
    assert.equal(
      consumer.db.prepare('SELECT count(*) AS n FROM inbox').get().n,
      1,
    )
    const [stale, fresh] = consumer.pending(4)
    assert.equal(stale.localCommitId, fresh.localCommitId)
    await assert.rejects(
      acknowledge(db, ctx, subscription, item.deliveryId, {
        leaseToken: stale.leaseToken,
        localCommitId: stale.localCommitId,
      }),
      /LEASE_STALE/,
    )
    consumer.settle(stale.id, 'STALE')
    const ack = await acknowledge(db, ctx, subscription, item.deliveryId, {
      leaseToken: fresh.leaseToken,
      localCommitId: fresh.localCommitId,
    })
    consumer.settle(fresh.id, 'ACKNOWLEDGED')
    assert.deepEqual(consumer.pending(4), [])
    appliedCursor = ack.laneCursor.sequence
    assert.equal(appliedCursor, item.sequence)
  } finally {
    consumer.db.close()
  }
  if (evidence) {
    await owner.screenshot({
      path: join(evidence, 'delivery-replay.png'),
      fullPage: true,
    })
    await writeFile(
      join(evidence, 'delivery-replay.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_SQLITE_READER_BFF_CHROMIUM',
          status: 'SUCCEEDED',
          receipt: result,
          attemptsBeforeReplay: '10',
          remoteCursorBeforeConsumerAck: '0',
          nextClaimAttempt: again.attemptNumber,
          unknownResponseRetriedWithOriginalKey: true,
          localInboxRows: 1,
          localJobs: 1,
          consumerReplayResult: 'DUPLICATE',
          remoteCursorAfterAck: appliedCursor,
          originalLeaseOutcome: 'STALE',
        },
        null,
        2,
      ) + '\n',
    )
  }
  await owner.getByRole('button', { name: 'Закрыть квитанцию' }).click()
}
