import process from 'node:process'
import { checkEventSearchLimits } from './event-search-limits.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { URL, URLSearchParams } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  deriveLaneId,
  hashEvent,
  hashPayload,
} from '../../../packages/protocol/dist/index.js'
import { manifest, envelope } from '../../demo-producer/test/support.mjs'

const bytes = (hex) => Buffer.from(hex.slice(2), 'hex')
const stream = '0x' + 'ad'.repeat(32)
const otherProducer = '0x' + 'cd'.repeat(20)
const firstSequence = 9007199254740993n

// Retained identity rows before verification, separate from the signed fixture and its chain observations.
async function append(db, ctx, producer, serviceClass, seq, previous) {
  const fields = {
    ...envelope,
    streamId: stream,
    producer,
    producerEpoch: 0n,
    serviceClass,
    sequence: seq,
    previousEventId: previous,
    createdAtMs: BigInt(envelope.createdAtMs),
    payloadHash: hashPayload(bytes(envelope.payload)),
  }
  const eventId = hashEvent(manifest.domain, fields),
    laneId = deriveLaneId(manifest.domain, fields)
  await db.query(
    'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,0,$4) ON CONFLICT DO NOTHING',
    [ctx, bytes(laneId), bytes(producer), bytes(stream)],
  )
  await db.query(
    `INSERT INTO reader.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
    SELECT $1,$2,id,$4,$5,$6,$7,$8,$9,$10,$11 FROM reader.lanes WHERE context_id=$1 AND lane_id=$3`,
    [
      ctx,
      bytes(eventId),
      bytes(laneId),
      String(seq),
      bytes(previous),
      bytes(fields.schemaId),
      fields.eventType,
      String(fields.createdAtMs),
      serviceClass,
      bytes(fields.payloadHash),
      bytes(envelope.payload),
    ],
  )
  return eventId
}
export async function checkEventSearch({
  admin,
  db,
  ctx,
  keyId,
  upstream,
  bearer,
  base,
  view,
  owner,
  known,
  evidence,
}) {
  const list = (q = {}) =>
    globalThis.fetch(
      upstream +
        '/v1/events?' +
        new URLSearchParams({ appId: manifest.appId, ...q }),
      {
        headers: { authorization: 'Bearer ' + bearer },
      },
    )
  const read = async (q) => {
    const r = await list(q)
    const result = await r.json()
    assert.equal(r.status, 200, result.error?.code)
    return result
  }
  let previous = envelope.previousEventId
  const expected = []
  for (let i = 0; i < 20; i++) {
    previous = await append(
      db,
      ctx,
      envelope.producer,
      2,
      firstSequence + BigInt(i),
      previous,
    )
    expected.push(previous)
  }
  const incompatible = await append(
    db,
    ctx,
    envelope.producer,
    1,
    firstSequence,
    previous,
  )
  const scoped = await append(
    db,
    ctx,
    otherProducer,
    1,
    firstSequence,
    previous,
  )
  const hidden = await read({ eventId: scoped })
  assert.equal(hidden.totalMatched, '0')
  await admin.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,0,1)",
    [keyId, bytes(manifest.appId), bytes(otherProducer)],
  )
  const extended = await read({ limit: '1' })
  assert.equal(extended.totalMatched, '24')
  assert.equal((await read({ eventId: incompatible })).totalMatched, '0')
  await admin.query(
    'DELETE FROM control.principal_grants WHERE principal_id=$1 AND producer=$2',
    [keyId, bytes(otherProducer)],
  )
  assert.equal((await list({ cursor: extended.nextCursor })).status, 409)
  const page = await read()
  assert.equal(page.totalMatched, '23')
  assert.equal(page.items.filter((e) => e.eventId === known.id).length, 1)
  const pending = page.items.find((r) => r.eventId === expected[0])
  assert(pending.blockingReasons.includes('AUTHORIZATION_UNCHECKED'))
  assert(!pending.blockingReasons.includes('UNAUTHORIZED'))
  const item = page.items.find((r) => r.eventId === known.id)
  assert.equal(item.occurrenceCount, '2')
  assert.deepEqual(item.chainStates, ['FINALIZED', 'ORPHANED'])
  assert.deepEqual(item.transports, ['CALLDATA'])
  const detail = await (
    await view.request.get(base + '/bff/v1/events/' + known.id)
  ).json()
  assert.deepEqual(item.blockingReasons, detail.blockingReasons)
  assert(page.items.every((r) => !('payload' in r || 'signature' in r)))
  assert.equal(
    (await read({ timeField: 'createdAt', timeFrom: '2024-01-01T00:00:00Z' }))
      .totalMatched,
    '0',
  )
  assert.equal(
    (
      await read({
        timeField: 'includedAt',
        timeFrom: '1970-01-01T00:01:40Z',
        timeTo: '1970-01-01T00:01:40Z',
      })
    ).totalMatched,
    '1',
  )
  assert.equal(
    (
      await read({
        timeField: 'finalizedAt',
        timeFrom: '2000-01-01T00:00:00Z',
        chainState: 'ORPHANED',
      })
    ).totalMatched,
    '0',
  )
  assert.equal(
    (
      await read({
        streamId: stream,
        sequenceFrom: String(firstSequence),
        sequenceTo: String(firstSequence),
      })
    ).items[0].eventId,
    expected[0],
  )
  assert.equal(
    (await list({ sequenceFrom: '10', sequenceTo: '9' })).status,
    400,
  )
  for (const filter of [{ policyVersion: '1' }, { timeField: 'acceptedAt' }]) {
    const rejected = await list(filter)
    assert.equal(rejected.status, 400)
    assert.equal((await rejected.json()).error.code, 'UNSUPPORTED_FILTER')
    const bff = await view.request.get(base + '/bff/v1/events?' + new URLSearchParams(filter))
    assert.equal(bff.status(), 400)
    assert.equal((await bff.json()).error.code, 'UNSUPPORTED_FILTER')
  }
  const first = view.waitForResponse((r) =>
    r.url().includes('/bff/v1/events?limit=20'),
  )
  await view.goto(base + '/events')
  const frozen = await (await first).json()
  assert.equal(frozen.totalMatched, '23')
  const stolen = await owner.request.get(
    base + '/bff/v1/events?cursor=' + encodeURIComponent(frozen.nextCursor),
  )
  assert.equal(stolen.status(), 409)
  const section = view.getByRole('region', { name: 'Каталог событий reader' })
  await section.getByText(/Страница 1 · Всего 23/).waitFor()
  await append(db, ctx, envelope.producer, 2, firstSequence + 20n, previous)
  const invalidSig = Buffer.alloc(64)
  await db.query(
    `INSERT INTO reader.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
    VALUES($1,$2,$3,$4,'INVALID','BB-1','catalogue-fixture')`,
    [ctx, bytes(previous), bytes(hashPayload(invalidSig)), invalidSig],
  )
  await db.query(
    `INSERT INTO reader.event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version)
    VALUES($1,$2,'INVALID',ARRAY['INVALID_SIGNATURE'],'UNCHECKED','UNCHECKED',1)`,
    [ctx, bytes(previous)],
  )
  await section.getByRole('button', { name: 'Следующая страница' }).click()
  await section.getByText(/Страница 2 · Всего 23/).waitFor()
  assert.equal(await section.locator('article').count(), 3)
  await section
    .locator('article')
    .filter({ hasText: previous })
    .getByText('UNVERIFIED', { exact: true })
    .waitFor()
  assert.equal(
    (await read({ eventId: previous })).items[0].verification,
    'INVALID',
  )
  await section.getByText('Фильтры событий', { exact: true }).click()
  await section.getByLabel('Stream ID').fill(stream)
  await section.getByLabel('С позиции').fill(String(firstSequence))
  await section.getByLabel('По позицию').fill(String(firstSequence))
  await section.getByRole('button', { name: 'Найти события' }).click()
  await section.getByText(/Страница 1 · Всего 1 ·/).waitFor()
  await section.getByRole('link', { name: expected[0] }).waitFor()
  assert.equal(
    new URL(view.url()).searchParams.get('sequenceFrom'),
    String(firstSequence),
  )
  await view.reload()
  await section.getByRole('link', { name: expected[0] }).waitFor()
  assert.equal(
    await section.getByLabel('С позиции').inputValue(),
    String(firstSequence),
  )
  assert(
    await view.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  )
  if (evidence)
    await section
      .locator('article')
      .screenshot({ path: join(evidence, 'search-event.png') })
  await section.getByRole('link', { name: expected[0] }).click()
  await view
    .getByRole('heading', { name: 'Карточка события', exact: true })
    .waitFor()
  const history = view.getByRole('link', { name: 'История событий этой lane' })
  const laneId = pending.laneId
  await history.focus()
  await history.press('Enter')
  await section.getByText(/Страница 1 · Всего 21 ·/).waitFor()
  assert.equal(new URL(view.url()).searchParams.get('laneId'), laneId)
  assert.equal(await section.getByLabel('Lane ID').inputValue(), laneId)
  await view.goBack()
  await history.waitFor()
  await view.goBack()
  await section.getByRole('link', { name: expected[0] }).waitFor()
  assert.equal((await read()).totalMatched, '24')
  if (evidence)
    await writeFile(
      join(evidence, 'event-search.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM',
          checkedAt: new Date().toISOString(),
          immutableSnapshotCount: frozen.totalMatched,
          newSnapshotCount: '24',
          largeSequence: String(firstSequence),
          logicalEventCountForTwoOccurrences: 1,
          occurrenceStates: item.chainStates,
          scopeChange: 409,
          frozenVerification: 'UNVERIFIED',
          currentVerification: 'INVALID',
          foreignSession: stolen.status(),
          outOfScopeCount: hidden.totalMatched,
          sameOccurrenceFinalityAndOrphanMatches: '0',
          filterUrlSurvivedReloadAndBack: true,
          laneHistoryAccessibleByKeyboard: true,
          viewportWidth: 360,
        },
        null,
        2,
      ) + '\n',
    )
  // Each independent scenario starts with all four snapshot slots available.
  const expireSnapshots = () => admin.query(
    "UPDATE reader.api_snapshots SET expires_at=clock_timestamp()-interval '1 second' WHERE principal_id=$1",
    [keyId],
  )
  await expireSnapshots()
  if (process.env.BB_TEST_EVENT_SEARCH_LIMITS === '1') {
    await checkEventSearchLimits({ db, ctx, read, list, evidence })
    await expireSnapshots()
  }
}
