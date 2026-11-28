import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { URL, URLSearchParams } from 'node:url'
import { deriveLaneId } from '../../../packages/protocol/dist/index.js'
import { projectNext } from '../../reader/dist/projections.js'
import { envelope, manifest } from '../../demo-producer/test/support.mjs'

const bytes = (value) => Buffer.from(value.slice(2), 'hex')
const toHex = (value) => '0x' + value.toString('hex')
function laneAt(n, epoch) {
  const stream = '0x' + BigInt(n).toString(16).padStart(64, '0')
  const id = deriveLaneId(manifest.domain, {
    appId: manifest.appId,
    producer: envelope.producer,
    producerEpoch: BigInt(epoch),
    streamId: stream,
  })
  return { id, stream }
}
async function insertLanes(db, ctx, epoch, lanes) {
  await db.query(
    `INSERT INTO reader.lanes(context_id,producer,producer_epoch,lane_id,stream_id)
    SELECT $1,$2,$3,id,stream FROM unnest($4::bytea[],$5::bytea[]) r(id,stream)`,
    [
      ctx,
      bytes(envelope.producer),
      String(epoch),
      lanes.map((l) => bytes(l.id)),
      lanes.map((l) => bytes(l.stream)),
    ],
  )
}

export async function checkLaneCatalogue({
  db,
  admin,
  ctx,
  keyId,
  upstream,
  bearer,
  view,
  owner,
  base,
  evidence,
  migration,
}) {
  const args = [keyId, bytes(manifest.appId), bytes(envelope.producer)]
  const grant = (epoch, cls) =>
    admin.query(
      "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
      [...args, epoch, cls],
    )
  const expire = () =>
    admin.query(
      "UPDATE reader.api_snapshots SET expires_at=clock_timestamp()-interval '1 second' WHERE principal_id=$1",
      [keyId],
    )
  const list = (q, path = 'lanes') =>
    globalThis.fetch(
      upstream +
        '/v1/' +
        path +
        '?' +
        new URLSearchParams({ appId: manifest.appId, ...q }),
      { headers: { authorization: 'Bearer ' + bearer } },
    )
  const read = async (q) => {
    const res = await list(q)
    const data = await res.json()
    assert.equal(res.status, 200, data.error?.code)
    return data
  }
  await expire()
  const known = (await read({ state: 'CONFLICT' })).items[0]
  assert(known.conflictAt)
  assert.equal(known.projection.state, 'PENDING')
  const epoch = Number(envelope.producerEpoch)
  const lanes = []
  let n = 1
  while (lanes.length < 21) {
    const lane = laneAt(n++, epoch)
    if (lane.id < known.laneId) lanes.push(lane)
  }
  await insertLanes(db, ctx, epoch, lanes)
  const hidden = (
    await db.query(
      'SELECT lane_id FROM reader.lanes WHERE context_id=$1 AND producer<>$2 LIMIT 1',
      [ctx, bytes(envelope.producer)],
    )
  ).rows[0]
  assert.equal(
    (await read({ laneId: toHex(hidden.lane_id) })).totalMatched,
    '0',
  )
  await grant(epoch, 1)
  const initial = await read({})
  assert.equal(
    new Set(initial.items.map((row) => row.laneId)).size,
    initial.items.length,
  )
  const order = initial.items.map((row) => row.laneId)
  assert.deepEqual(order, [...order].sort())
  const focus = view.waitForResponse((r) =>
    r.url().includes('/bff/v1/lanes?limit=20'),
  )
  await view.goto(base + '/events')
  await view.getByRole('link', { name: 'Каталог lane', exact: true }).click()
  const first = await (await focus).json()
  assert.equal(first.totalMatched, initial.totalMatched)
  assert(!first.items.some((row) => row.laneId === known.laneId))
  const section = view.getByRole('region', { name: 'Список lane' })
  assert.equal(
    (
      await owner.request.get(
        base + '/bff/v1/lanes?cursor=' + encodeURIComponent(first.nextCursor),
      )
    ).status(),
    409,
  )
  await insertLanes(db, ctx, epoch, [laneAt(n++, epoch)])
  while (await projectNext(db, ctx)) {
    /* Drain local projection work. */
  }
  await section.getByRole('button', { name: 'Следующая страница' }).click()
  const article = section.locator('article').filter({
    has: view.getByRole('link', { name: known.laneId, exact: true }),
  })
  await article.getByText('Ожидают пересчёта', { exact: true }).waitFor()
  const freshCount = (await read({})).totalMatched
  assert.equal(Number(freshCount), Number(first.totalMatched) + 1)
  const current = (await read({ laneId: known.laneId })).items[0]
  assert.equal(current.projection.state, 'CURRENT')
  assert.equal(current.projection.finalized.sequence, '2')
  await section.getByText('Фильтры lane', { exact: true }).click()
  await section
    .getByLabel('Состояние', { exact: true })
    .selectOption('CONFLICT')
  await section.getByRole('button', { name: 'Найти lane' }).click()
  await article.getByText('Первая спорная позиция').waitFor()
  await section.getByText(/Страница 1 · Всего 1 ·/).waitFor()
  assert.equal(new URL(view.url()).searchParams.get('state'), 'CONFLICT')
  await view.reload()
  await article.getByRole('link', { name: known.laneId, exact: true }).waitFor()
  assert(
    await view.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  )
  if (evidence)
    await article.screenshot({ path: join(evidence, 'lane-catalogue.png') })
  await article
    .getByRole('link', { name: known.laneId, exact: true })
    .press('Enter')
  await view.getByRole('heading', { name: 'Состояние lane' }).waitFor()
  await view.goBack()
  await article.getByRole('link', { name: 'История событий этой lane' }).click()
  await view.waitForURL(
    (u) =>
      u.pathname === '/events' && u.searchParams.get('laneId') === known.laneId,
  )
  await expire()
  const fresh = await read({ limit: '1' })
  assert.equal((await list({ cursor: fresh.nextCursor }, 'events')).status, 409)
  assert.equal(
    (await list({ cursor: fresh.nextCursor, state: 'PENDING' })).status,
    409,
  )
  assert.equal((await list({ serviceClass: '1' })).status, 400)
  await admin.query(
    "DELETE FROM control.principal_grants WHERE principal_id=$1 AND app_id=$2 AND producer=$3 AND producer_epoch=$4 AND action='events:read' AND service_class=1",
    [...args, epoch],
  )
  assert.equal((await list({ cursor: fresh.nextCursor })).status, 409)
  await expire()
  const expired = await list({ cursor: fresh.nextCursor })
  assert.equal(expired.status, 410)
  assert.equal((await expired.json()).error.code, 'CURSOR_EXPIRED')
  for (const resource of ['events', 'lanes', 'events', 'lanes']) {
    const active = await list({ limit: '1' }, resource)
    assert.equal(active.status, 200)
    assert((await active.json()).hasMore)
  }
  const exhausted = await list({ limit: '1' })
  assert.equal(exhausted.status, 429)
  assert.equal((await exhausted.json()).error.code, 'SNAPSHOT_LIMIT')
  if (evidence)
    await writeFile(
      join(evidence, 'lane-catalogue.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM',
          checkedAt: new Date().toISOString(),
          oldCount: first.totalMatched,
          newCount: freshCount,
          migration,
          savedProjection: known.projection.state,
          currentProjection: current.projection.state,
          conflictAt: current.conflictAt,
          scopeChangedStatus: 409,
          foreignSessionStatus: 409,
          expiredCursorStatus: expired.status,
          sharedQuotaStatus: exhausted.status,
          filteredAfterReload: true,
          viewportWidth: 360,
        },
        null,
        2,
      ) + '\n',
    )
  if (process.env.BB_TEST_LANE_LIMITS === '1') {
    await expire()
    const scaleEpoch = '901'
    await grant(scaleEpoch, 2)
    for (let start = 1; start <= 100001; start += 2048) {
      const rows = Array.from(
        { length: Math.min(2048, 100002 - start) },
        (_, i) => laneAt(start + i, scaleEpoch),
      )
      await insertLanes(db, ctx, scaleEpoch, rows)
    }
    const broad = await list({ producerEpoch: scaleEpoch })
    assert.equal(broad.status, 422)
    assert.equal((await broad.json()).error.code, 'FILTER_TOO_BROAD')
    // Make exactly one lane pending; all others have a current zero prefix.
    const pendingId = laneAt(100001, scaleEpoch).id
    await db.query(
      'INSERT INTO reader.projection_work(lane_pk) SELECT id FROM reader.lanes WHERE context_id=$1 AND lane_id=$2',
      [ctx, bytes(pendingId)],
    )
    const one = await read({ producerEpoch: scaleEpoch, state: 'PENDING' })
    assert.deepEqual(
      one.items.map((l) => l.laneId),
      [pendingId],
    )
    const start = Date.now()
    const max = await read({
      producerEpoch: scaleEpoch,
      state: 'CURRENT',
      limit: '500',
    })
    const elapsedMs = Date.now() - start
    assert.equal(max.totalMatched, '100000')
    assert.equal(max.items.length, 500)
    assert(max.hasMore)
    const saved = (
      await db.query(
        'SELECT metadata FROM reader.api_snapshot_rows WHERE snapshot_id=$1 AND ordinal=1',
        [max.snapshot.id],
      )
    ).rows[0].metadata
    assert(!Object.hasOwn(saved, 'laneKey'))
    if (evidence)
      await writeFile(
        join(evidence, 'lane-catalogue-limits.json'),
        JSON.stringify(
          {
            source: 'LOCAL_POSTGRESQL_READER',
            checkedAt: new Date().toISOString(),
            inserted: 100001,
            broadStatus: broad.status,
            matched: max.totalMatched,
            pageSize: max.items.length,
            elapsedMs,
            pendingMatches: one.totalMatched,
          },
          null,
          2,
        ) + '\n',
      )
  }
  await expire()
}
