import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { hashPayload } from '../../../packages/protocol/dist/index.js'
import { URLSearchParams } from 'node:url'

export async function checkEventPages({
  admin,
  db,
  page,
  viewer,
  base,
  upstream,
  appId,
  ctx,
  event,
  bearer,
  grant,
  keyId,
  evidence,
  readerMigration,
}) {
  const startedAt = new Date().toISOString()
  const eventId = Buffer.from(event.id.slice(2), 'hex')
  const args = [ctx, eventId]
  const path = '/events/' + event.id
  const firstVisit = base + path
  const readerPage = (resource, filters = {}, id = event.id) =>
    globalThis.fetch(
      upstream +
        '/v1/events/' +
        id +
        '/' +
        resource +
        '?' +
        new URLSearchParams(filters),
      { headers: { authorization: 'Bearer ' + bearer } },
    )
  const from = async (response) => {
    assert.equal(response.status, 200)
    return response.json()
  }
  // The reader API never sends raw bytes in the collections.
  for (let i = 1; i <= 22; i++)
    await event.addSignature(
      '0xff' + i.toString(16).padStart(2, '0'),
      'INVALID',
    )
  await db.query(
    `INSERT INTO reader.event_occurrences(publication_id,record_index,context_id,event_id,signature_id,record_result,authentic_authorized)
     SELECT o.publication_id,n,o.context_id,o.event_id,o.signature_id,o.record_result,o.authentic_authorized
     FROM reader.event_occurrences o JOIN reader.publications p ON p.id=o.publication_id
     JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
     CROSS JOIN generate_series(1,21) n WHERE o.context_id=$1 AND o.event_id=$2 AND b.finalized`,
    args,
  )
  await page.goto(firstVisit)
  await page.getByText('Результаты проверки подписей (23)').click()
  const opened = page.waitForResponse((r) =>
    r.url().includes('/signatures?limit=20'),
  )
  await page.getByRole('button', { name: 'Открыть все подписи' }).click()
  const sig = await (await opened).json()
  assert.equal(sig.totalMatched, '23')
  assert.equal(sig.items.length, 20)
  assert(
    sig.items.every(
      (x) => Object.keys(x).sort().join(',') === 'cryptoResult,signatureHash',
    ),
  )
  const foreign = await viewer.request.get(
    base +
      '/bff/v1' +
      path +
      '/signatures?cursor=' +
      encodeURIComponent(sig.nextCursor),
  )
  assert.equal(foreign.status(), 409)
  const invalid =
    sig.nextCursor.slice(0, -1) + (sig.nextCursor.endsWith('a') ? 'b' : 'a')
  assert.equal(
    (
      await page.request.get(
        base +
          '/bff/v1' +
          path +
          '/signatures?cursor=' +
          encodeURIComponent(invalid),
      )
    ).status(),
    400,
  )
  await event.addSignature('0xffee', 'INVALID')
  const sigBox = page
    .locator('details')
    .filter({ hasText: 'Результаты проверки подписей' })
  const continued = page.waitForResponse((r) =>
    r.url().includes('/signatures?limit=20&cursor='),
  )
  await sigBox.getByRole('button', { name: 'Следующая страница' }).click()
  const tail = await (await continued).json()
  assert.deepEqual(tail.snapshot, sig.snapshot)
  assert.equal(tail.items.length, 3)
  assert.equal(tail.hasMore, false)
  assert.equal(
    new Set([...sig.items, ...tail.items].map((s) => s.signatureHash)).size,
    23,
  )
  await sigBox.getByText(/Страница 2 · Всего 23/).waitFor()
  assert(
    await page.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  )
  if (evidence)
    await sigBox.screenshot({ path: join(evidence, 'signature-page.png') })
  const last = tail.items.at(-1).signatureHash
  await page.getByLabel('Версия подписи').selectOption(last)
  await page.getByRole('button', { name: 'Открыть payload и подпись' }).click()
  const selected = await db.query(
    'SELECT signature FROM reader.event_signatures WHERE context_id=$1 AND event_id=$2 AND signature_hash=$3',
    [...args, Buffer.from(last.slice(2), 'hex')],
  )
  await page
    .getByText('0x' + selected.rows[0].signature.toString('hex'), {
      exact: true,
    })
    .waitFor()
  const back = page.waitForResponse((r) =>
    r.url().includes('/signatures?limit=20&cursor='),
  )
  await sigBox.getByRole('button', { name: 'Предыдущая страница' }).click()
  assert.equal((await back).status(), 200)
  await sigBox.getByText(/Страница 1 · Всего 23/).waitFor()
  const occFirst = page.waitForResponse((r) =>
    r.url().includes('/occurrences?limit=20'),
  )
  await page.getByRole('button', { name: 'Открыть все включения' }).click()
  const occ = await (await occFirst).json()
  assert.equal(occ.totalMatched, '23')
  await db.query(
    `UPDATE reader.publication_contents SET availability='UNAVAILABLE' WHERE publication_id IN (
       SELECT publication_id FROM reader.event_occurrences WHERE context_id=$1 AND event_id=$2)`,
    args,
  )
  const occBox = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Включения в цепочку' }) })
  const occNext = page.waitForResponse((r) =>
    r.url().includes('/occurrences?limit=20&cursor='),
  )
  await occBox.getByRole('button', { name: 'Следующая страница' }).click()
  const occTail = await (await occNext).json()
  assert.deepEqual(occTail.snapshot, occ.snapshot)
  assert.equal(occTail.items.length, 3)
  assert(occTail.items.every((o) => o.availability === 'AVAILABLE'))
  await occBox.getByText(/Страница 2 · Всего 23/).waitFor()
  const current = await from(
    await readerPage('occurrences', {
      appId,
      availability: 'UNAVAILABLE',
      chainState: 'FINALIZED',
      blockFrom: '42',
      blockTo: '42',
    }),
  )
  assert.equal(current.totalMatched, '22')
  assert(current.items.every((o) => o.availability === 'UNAVAILABLE'))
  await occBox.getByText('Фильтр включений', { exact: true }).click()
  await occBox.getByLabel('Состояние включения').selectOption('ORPHANED')
  await occBox.getByLabel('Доступность данных').selectOption('UNAVAILABLE')
  await occBox.getByRole('button', { name: 'Применить фильтр' }).click()
  await occBox.getByText(/Страница 1 · Всего 1 ·/).waitFor()
  assert.equal(await occBox.locator('article').count(), 1)
  await occBox.getByLabel('Доступность данных').selectOption('AVAILABLE')
  await occBox.getByRole('button', { name: 'Применить фильтр' }).click()
  await occBox.getByText('По фильтру включений ничего не найдено.').waitFor()
  const fresh = await from(await readerPage('signatures', { appId }))
  assert.equal(fresh.totalMatched, '24')
  const bounded = await from(
    await readerPage('signatures', {
      appId,
      limit: '1',
      cryptoResult: 'INVALID',
    }),
  )
  const token = bounded.nextCursor
  assert.equal(
    (await readerPage('signatures', { cursor: token, limit: '2' })).status,
    409,
  )
  assert.equal(
    (await readerPage('signatures', { cursor: token, cryptoResult: 'VALID' }))
      .status,
    409,
  )
  assert.equal((await readerPage('occurrences', { cursor: token })).status, 409)
  assert.equal(
    (
      await readerPage('signatures', {
        cursor: token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a'),
      })
    ).status,
    400,
  )
  assert.equal(
    (await readerPage('signatures', { appId, limit: '501' })).status,
    400,
  )
  assert.equal(
    (await readerPage('signatures', { appId, txHash: event.id })).status,
    400,
  )
  assert.equal((await readerPage('signatures', { cursor: token })).status, 200)
  await admin.query(
    "DELETE FROM control.principal_grants WHERE principal_id=$1 AND action='events:read'",
    [keyId],
  )
  assert.equal((await readerPage('signatures', { cursor: token })).status, 403)
  await grant('events:read')
  await admin.query(
    "UPDATE reader.api_snapshots SET expires_at=clock_timestamp()-interval '1 second' WHERE principal_id=$1",
    [keyId],
  )
  assert.equal((await readerPage('signatures', { cursor: token })).status, 410)
  await sigBox.getByRole('button', { name: 'Следующая страница' }).click()
  await sigBox.getByRole('button', { name: 'Открыть новый снимок' }).click()
  await sigBox.getByText(/Страница 1 · Всего 24/).waitFor()
  const parallel = await Promise.all(
    Array.from({ length: 5 }, () =>
      readerPage('signatures', { appId, limit: '1' }),
    ),
  )
  assert.deepEqual(
    parallel.map((r) => r.status).sort(),
    [200, 200, 200, 429, 429],
  )
  await admin.query(
    "UPDATE reader.api_snapshots SET expires_at=clock_timestamp()-interval '1 second' WHERE principal_id=$1",
    [keyId],
  )
  const blocker = await admin.connect()
  let busy
  try {
    await blocker.query('BEGIN')
    await blocker.query(
      'LOCK TABLE reader.event_signatures IN ACCESS EXCLUSIVE MODE',
    )
    busy = await readerPage('signatures', { appId })
    assert.equal(busy.status, 503)
    assert.equal((await busy.json()).error.code, 'SNAPSHOT_BUILD_BUSY')
  } finally {
    await blocker.query('ROLLBACK')
    blocker.release()
  }
  const activeCount = async () =>
    Number(
      (
        await admin.query(
          'SELECT count(*) FROM reader.api_snapshots WHERE principal_id=$1 AND expires_at>clock_timestamp()',
          [keyId],
        )
      ).rows[0].count,
    )
  assert.equal(await activeCount(), 0)
  // Four-byte synthetic INVALID signatures. Use the real Keccak for every stored signature.
  const missing = 100001 - Number(fresh.totalMatched)
  for (let start = 0; start < missing; start += 4096) {
    const signatures = Array.from(
      { length: Math.min(4096, missing - start) },
      (_, offset) => {
        const bytes = Buffer.alloc(4)
        bytes.writeUInt32BE(start + offset)
        return bytes
      },
    )
    await db.query(
      `INSERT INTO reader.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
       SELECT $1,$2,h,s,'INVALID','BB-1','page-boundary' FROM unnest($3::bytea[],$4::bytea[]) item(h,s)`,
      [
        ...args,
        signatures.map((s) => Buffer.from(hashPayload(s).slice(2), 'hex')),
        signatures,
      ],
    )
  }
  const tooBroad = await readerPage('signatures', { appId })
  assert.equal(tooBroad.status, 422)
  assert.equal((await tooBroad.json()).error.code, 'FILTER_TOO_BROAD')
  assert.equal(await activeCount(), 0)
  const maximum = await from(
    await readerPage('signatures', {
      appId,
      cryptoResult: 'INVALID',
      limit: '500',
    }),
  )
  assert.equal(maximum.totalMatched, '100000')
  assert.equal(maximum.items.length, 500)
  await sigBox.getByText('Фильтр подписей', { exact: true }).click()
  await sigBox.getByRole('button', { name: 'Применить фильтр' }).click()
  await sigBox.getByText('Более 100 000 записей. Сузьте фильтр и повторите запрос.', { exact: true }).waitFor()
  await sigBox.getByLabel('Хеш искомой подписи').fill(last)
  await sigBox.getByRole('button', { name: 'Применить фильтр' }).click()
  await sigBox.getByText(/Страница 1 · Всего 1 ·/).waitFor()
  await sigBox.getByText(last, { exact: true }).waitFor()
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    source: 'POSTGRESQL_READER_BFF_CHROMIUM',
    readerMigration,
    signatureRowsAtSnapshot: 23,
    signatureRowsAfterInsert: 24,
    occurrenceRowsAtSnapshot: 23,
    laterPageAvailability: 'AVAILABLE',
    newSnapshotAvailability: 'UNAVAILABLE',
    foreignSessionStatus: foreign.status(),
    revokedScopeStatus: 403,
    expiredStatus: 410,
    successfulConcurrentAllocations: 3,
    quotaStatus: 429,
    buildTimeoutStatus: busy.status,
    tooBroadStatus: tooBroad.status,
    maximumRows: maximum.totalMatched,
    maximumPageSize: maximum.items.length,
    narrowedBySignatureHashInBrowser: 1,
    emptyOccurrenceFilterInBrowser: true,
  }
}
