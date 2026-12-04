import { courseCaptures } from './course-captures.mjs'
import { checkRetrievalRetry, recoveryFixture } from './retrieval-retry.mjs'
import { checkPublication } from './publication-read.mjs'
// The read path starts with retained BB-1 evidence in an isolated PostgreSQL cluster.
import test from 'node:test'
import { checkNotifications } from './reader-notifications.mjs'
import { checkLaneCatalogue } from './lane-catalogue.mjs'
import { checkLane } from './lane-read.mjs'
import { checkEventSearch } from './event-search.mjs'
import { checkEventPages } from './event-pages.mjs'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import { chromium } from 'playwright-core'
import { migrateStore } from '@blobbus/db/migrations'
import { formatApiKey } from '@blobbus/config/api-key'
import { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import {
  deriveLaneId,
  hashEvent,
  hashPayload,
  verifyRecord,
} from '../../../packages/protocol/dist/index.js'
import {
  manifest,
  envelope,
  signer,
} from '../../demo-producer/test/support.mjs'
import { provisionReader } from '../../reader/dist/scanner.js'
import { deliveryServer } from '../../reader/dist/delivery-api.js'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { dashboardServer } from '../dist/server.js'
import { mountWeb } from '../dist/web.js'

const hex = (s) => Buffer.from(s.slice(2), 'hex')
async function retain(
  pool, ctx, bytes, sequence, previousEventId, serviceClass = envelope.serviceClass,
) {
  const m = {
    ...envelope,
    serviceClass,
    producerEpoch: BigInt(envelope.producerEpoch),
    createdAtMs: BigInt(envelope.createdAtMs),
    sequence: BigInt(sequence),
    previousEventId,
    payloadHash: hashPayload(bytes),
  }
  const id = hashEvent(manifest.domain, m),
    laneId = deriveLaneId(manifest.domain, m)
  const sig = await signer.sign({ hash: id })
  await pool.query(
    'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [ctx, hex(laneId), hex(m.producer), m.producerEpoch, hex(m.streamId)],
  )
  await pool.query(
    `INSERT INTO reader.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
    SELECT $1,$2,id,$4,$5,$6,$7,$8,$9,$10,$11 FROM reader.lanes WHERE context_id=$1 AND lane_id=$3`,
    [
      ctx,
      hex(id),
      hex(laneId),
      sequence,
      hex(m.previousEventId),
      hex(m.schemaId),
      m.eventType,
      m.createdAtMs,
      m.serviceClass,
      hex(m.payloadHash),
      bytes,
    ],
  )
  const addSignature = async (s, verdict) =>
    pool.query(
      `INSERT INTO reader.event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
    VALUES ($1,$2,$3,$4,$5,'BB-1','ui-fixture')`,
      [ctx, hex(id), hex(hashPayload(hex(s))), hex(s), verdict],
    )
  const checked = await verifyRecord(
    {
      chainId: manifest.domain.chainId,
      registry: manifest.domain.verifyingContract,
      appId: manifest.appId,
    },
    { ...m, signature: sig, payload: '0x' + bytes.toString('hex') },
    manifest.policy,
  )
  assert(checked.valid || checked.authenticAuthorized)
  await addSignature(sig, 'VALID')
  await pool.query(
    `INSERT INTO reader.event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version)
    VALUES ($1,$2,$3,$4,$5,'AUTHORIZED',1)`,
    [
      ctx,
      hex(id),
      checked.valid ? 'VALID' : 'INVALID',
      checked.valid ? [] : [checked.reason],
      checked.valid
        ? 'VALID'
        : checked.reason === 'INVALID_SCHEMA'
          ? 'INVALID'
          : 'UNCHECKED',
    ],
  )
  return { id, sig, addSignature }
}

async function retainOccurrence(pool, ctx, record, canonical) {
  const block = Buffer.alloc(32, canonical ? 2 : 1)
  const tx = Buffer.alloc(32, 3)
  const pub = randomUUID()
  await pool.query(
    `INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized)
     VALUES($1,$2,42,$3,100,'ui-fixture',$4,$4)`,
    [manifest.domain.chainId, block, Buffer.alloc(32), canonical],
  )
  if (canonical)
    await pool.query(
      `INSERT INTO reader.finality_anchors(context_id,number,block_hash,source_id)
       VALUES($1,42,$2,'ui-fixture')`,
      [ctx, block],
    )
  await pool.query(
    `INSERT INTO reader.publications(id,context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,
       publisher,topics,log_data,advertised,receipt_status,direct_call)
     VALUES($1,$2,$3,$4,$5,0,6,'CALLDATA',$6,'{}','','{}',true,true)`,
    [pub, ctx, manifest.domain.chainId, block, tx, hex(envelope.producer)],
  )
  await pool.query(
    `INSERT INTO reader.publication_contents(publication_id,availability,structure_status)
     VALUES($1,'AVAILABLE','VALID')`,
    [pub],
  )
  await pool.query(
    `INSERT INTO reader.event_occurrences(publication_id,record_index,context_id,event_id,signature_id,record_result,authentic_authorized)
     SELECT $1,0,context_id,event_id,id,'VALID',true FROM reader.event_signatures
     WHERE context_id=$2 AND event_id=$3 AND signature_hash=$4`,
    [pub, ctx, hex(record.id), hex(hashPayload(hex(record.sig)))],
  )
  return '0x' + block.toString('hex')
}

test('explicit evidence read, binary download, signed identity and intersected grants at mobile width', async (t) => {
  const admin = new pg.Pool(),
    owner = new pg.Pool({ user: 'bb_test_migrator' }),
    db = new pg.Pool({ user: 'bb_test_reader' }),
    control = new pg.Pool({ user: 'bb_test_control' }),
    grants = new pg.Pool({ user: 'bb_test_intake_auth' })
  let browser, bff, reader
  // Close consumers of SSE before their services and PostgreSQL pools.
  t.after(() => browser?.close())
  for (const service of [() => bff, () => reader]) {
    t.after(async () => {
      const server = service()
      server?.server.closeAllConnections()
      await server?.close()
    })
  }
  t.after(() =>
    Promise.all([admin, owner, db, control, grants].map((p) => p.end())),
  )
  const initialReader = await migrateStore(owner, 'reader', 12)
  await migrateStore(owner, 'control')
  const ctx = await provisionReader(owner, manifest, '1')
  const known = await retain(
    db, ctx, hex(envelope.payload), 1, envelope.previousEventId,
  )
  assert.equal(known.id, envelope.expectedEventId)
  const orphan = await retainOccurrence(db, ctx, known, false)
  const finalized = await retainOccurrence(db, ctx, known, true)
  await migrateStore(owner, 'reader', 13)
  const saved = (
    await db.query(
      `INSERT INTO reader.api_snapshots(principal_id,slot,context_id,event_id,resource,filters,page_size)
     VALUES($1,1,$2,$3,'occurrences',$4,1) RETURNING id`,
      [
        randomUUID(),
        ctx,
        hex(known.id),
        {
          appId: manifest.appId,
          sort: 'blockNumber,logIndex,recordIndex,publicationId',
        },
      ],
    )
  ).rows[0].id
  await db.query(
    `INSERT INTO reader.api_snapshot_rows(snapshot_id,ordinal,metadata)
     SELECT $1,row_number() OVER(ORDER BY number,log_index,record_index,id),metadata FROM reader.occurrence_metadata WHERE context_id=$2 AND event_id=$3`,
    [saved, ctx, hex(known.id)],
  )
  await migrateStore(owner, 'reader', 14)
  const note = '<b>Сохранённая строка</b>'
  const prefix = Buffer.concat([
    Buffer.from(note),
    Buffer.alloc(4095 - Buffer.byteLength(note), 0x61),
  ])
  const utf8 = Buffer.concat([prefix, Buffer.from('Ж-end')])
  const text = await retain(db, ctx, utf8, 2, known.id)
  const alt = '0x010203'
  await text.addSignature(alt, 'INVALID')
  const binary = Buffer.alloc(8193, 0xff)
  const bin = await retain(db, ctx, binary, 3, text.id)
  const auth = new DashboardAuth(
    control,
    await Passwords.create(),
    randomBytes(32),
    manifest,
  )
  const users = new OwnerUsers(auth, randomBytes(32))
  const pass = randomBytes(24).toString('hex')
  const ownerId = await auth.bootstrap(
    {
      login: 'evidence.owner',
      displayName: 'Локальная проверка',
      scopes: ['events:read', 'payload:read', 'deliveries:read'],
      appIds: [manifest.appId],
    },
    pass,
  )
  const session = await auth.login(
    'evidence.owner',
    pass,
    '127.0.0.1',
    undefined,
  )
  const viewerPass = randomBytes(24).toString('hex')
  await users.mutate(
    session.token,
    session.view.csrfToken,
    'CREATE',
    null,
    randomUUID(),
    {
      login: 'metadata.viewer',
      displayName: 'Читатель метаданных',
      role: 'viewer',
      initialPassword: viewerPass,
      appIds: [manifest.appId],
      scopes: ['events:read'],
      reason: 'Проверка метаданных',
    },
  )
  const keyId = randomUUID(),
    secret = randomBytes(32)
  await admin.query(
    'INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,$4,$5)',
    [
      keyId,
      createHash('sha256').update(secret).digest(),
      ownerId,
      'evidence read',
      'local-demo',
    ],
  )
  const grant = (action) =>
    admin.query(
      'INSERT INTO control.principal_grants VALUES($1,$2,$3,$4,$5,$6)',
      [
        keyId,
        hex(manifest.appId),
        action,
        hex(envelope.producer),
        envelope.producerEpoch,
        envelope.serviceClass,
      ],
    )
  for (const action of ['events:read', 'payload:read']) await grant(action)
  const controlKey = randomBytes(32).toString('hex')
  reader = deliveryServer(db, grants, ctx, manifest.appId, undefined, {
    key: controlKey,
    sources: ['network', 'archive/s3'],
  })
  let reads = 0
  reader.addHook('onRequest', async (r, reply) => {
    if (r.headers['x-test-hold-sse'] === '1' && r.url.startsWith('/v1/notifications?')) {
      const write = reply.raw.write.bind(reply.raw)
      reply.raw.write = (chunk, ...rest) => {
        const accepted = write(chunk, ...rest)
        return typeof chunk === 'string' && chunk.startsWith('id:') ? false : accepted
      }
    }
    if (r.url.includes('/content')) reads++
  })
  const upstream = await reader.listen({ host: '127.0.0.1', port: 0 })
  const authHeader = { authorization: 'Bearer ' + formatApiKey(keyId, secret) }
  const firstPage = await globalThis.fetch(upstream + '/v1/events?limit=1&appId=' + manifest.appId, { headers: authHeader })
  assert.equal(firstPage.status, 200, firstPage.ok ? undefined : (await firstPage.json()).error.code)
  const beforeUpgrade = await firstPage.json()
  assert.equal(beforeUpgrade.totalMatched, '3')
  assert.equal(beforeUpgrade.items[0].eventId, known.id)
  const migration = await migrateStore(owner, 'reader')
  const nextPage = await globalThis.fetch(upstream + '/v1/events?cursor=' + encodeURIComponent(beforeUpgrade.nextCursor), { headers: authHeader })
  assert.equal(nextPage.status, 200)
  const continued = await nextPage.json()
  assert.deepEqual(continued.snapshot, beforeUpgrade.snapshot)
  assert.equal(continued.items[0].eventId, text.id)
  await admin.query("UPDATE reader.api_snapshots SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [beforeUpgrade.snapshot.id])
  const retained = await db.query(
    'SELECT s.scope_digest,r.metadata FROM reader.api_snapshots s JOIN reader.api_snapshot_rows r ON r.snapshot_id=s.id WHERE s.id=$1 ORDER BY r.ordinal',
    [saved],
  )
  assert.equal(retained.rows.length, 2)
  assert.equal(retained.rows[0].scope_digest, null)
  assert.deepEqual(retained.rows.map((r) => r.metadata.chainState).sort(), [
    'FINALIZED',
    'ORPHANED',
  ])
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((done) => probe.close(done))
  const base = 'http://127.0.0.1:' + port
  bff = dashboardServer(
    auth,
    new JobDraftClient('http://127.0.0.1:1', randomBytes(32).toString('hex')),
    base,
    users,
    true,
    new ReaderEventClient(
      upstream,
      formatApiKey(keyId, secret),
      manifest,
      controlKey,
    ),
  )
  await mountWeb(bff, 'local-demo', 'Проверка свидетельств', true)
  await bff.listen({ host: '127.0.0.1', port })
  browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH
      ? { executablePath: process.env.BB_CHROMIUM_PATH }
      : {}),
  })
  async function login(name, password, id) {
    const page = await browser.newPage({
      viewport: { width: 360, height: 800 },
      locale: 'ru-RU',
    })
    await page.goto(base + '/events/' + id)
    await page.getByLabel('Логин', { exact: true }).fill(name)
    await page.getByLabel('Пароль', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
    await page
      .getByRole('heading', { name: 'Содержимое события', exact: true })
      .waitFor()
    return page
  }
  const course = courseCaptures('reader',browser,manifest)
  const view = await login('metadata.viewer', viewerPass, known.id)
  await view.getByText('Для просмотра требуется право payload:read.').waitFor()
  const path = '/bff/v1/events/' + known.id
  const meta = await (await view.request.get(base + path)).json()
  assert.equal(meta.payloadBytes, hex(envelope.payload).length)
  for (const [block, state] of [[orphan, 'ORPHANED'], [finalized, 'FINALIZED']]) {
    const article = view.locator('article').filter({ hasText: block })
    await article.getByText(state, { exact: true }).waitFor()
    assert.equal(await article.getByText('6', { exact: true }).count(), 1)
    assert.equal(await article.getByText('Финальность подтверждена reader').count(), state === 'FINALIZED' ? 1 : 0)
  }
  const publicationId = meta.occurrences.find(
    (o) => o.blockHash === finalized,
  ).publicationId
  const orphanPublicationId = meta.occurrences.find(
    (o) => o.blockHash === orphan,
  ).publicationId
  await view
    .locator('article')
    .filter({ hasText: finalized })
    .getByRole('link', { name: 'Свидетельство публикации' })
    .click()
  await view.getByRole('heading', { name: 'Публикация в сети' }).waitFor()
  await view.getByText('Запись 0 · VALID').waitFor()
  await course.step('SC-024','viewer',view.getByRole('heading',{name:'Публикация в сети'}),'Из истории события открыта конкретная публикация, привязанная к блоку и транзакции.',{eventId:known.id,publicationId})
  const validPublication = await (
    await view.request.get(base + '/bff/v1/publications/' + publicationId)
  ).json()
  assert.equal(validPublication.availability, 'AVAILABLE')
  assert.equal(validPublication.verificationPending, false)
  assert.equal(validPublication.batchStatus, 'VALID')
  await view.goBack()
  assert.equal(meta.schemaResult, 'VALID')
  assert.equal(meta.authorizationResult, 'AUTHORIZED')
  await view.getByText('Результаты проверки подписей (1)').click()
  await view.getByRole('heading', { name: 'VALID', exact: true }).waitFor()
  assert(!('payload' in meta) && !('signature' in meta))
  const metadataOnlyStatus = (
    await view.request.get(base + path + '/content')
  ).status()
  assert.equal(metadataOnlyStatus, 403)
  assert.equal(reads, 0)
  const page = await login('evidence.owner', pass, text.id)
  const opened = page.getByRole('button', { name: 'Открыть payload и подпись' })
  await page.getByText('Подписанные поля и проверка').click()
  assert.equal(
    await page.getByRole('link', { name: 'Открыть предшественника' }).getAttribute('href'),
    '/events/' + known.id,
  )
  await page.getByText('Время создания по часам производителя', { exact: false }).waitFor()
  await page.getByText('Первое наблюдение reader', { exact: false }).waitFor()
  await page.getByText('INVALID_SCHEMA', { exact: true }).waitFor()
  await page.getByText('Результаты проверки подписей (2)').click()
  for (const verdict of ['VALID', 'INVALID'])
    await page.getByRole('heading', { name: verdict, exact: true }).waitFor()
  const automaticContentRequests = reads
  assert.equal(automaticContentRequests, 0)
  await opened.click()
  const preview = page.locator('.event-preview')
  await preview.waitFor()
  assert.equal(await preview.textContent(), prefix.toString())
  assert.equal(await preview.locator('*').count(), 0)
  assert.equal(await page.getByText(text.sig, { exact: true }).count(), 1)
  const altHash = hashPayload(hex(alt))
  await page.getByLabel('Версия подписи').selectOption(altHash)
  assert.equal(await preview.count(), 0)
  await opened.click()
  await page.getByText(alt, { exact: true }).waitFor()
  async function download(expected) {
    const pending = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Скачать payload' }).click()
    const file = await pending
    assert.deepEqual(await readFile(await file.path()), expected)
  }
  await download(utf8)
  const bad = await page.request.get(
    base + path + '/content?signatureHash=' + altHash,
  )
  assert.equal(bad.status(), 404)
  const evidence = process.env.BB_TEST_CONTENT_EVIDENCE
  assert(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
  )
  await page.goto(base + '/events/' + known.id)
  await opened.click()
  assert.equal(await preview.textContent(), hex(envelope.payload).toString())
  assert.equal(
    await page.getByText(envelope.signature, { exact: true }).count(),
    1,
  )
  if (evidence) {
    await mkdir(evidence, { recursive: true })
    await page
      .locator('section')
      .filter({
        has: page.getByRole('heading', {
          name: 'Содержимое события',
          exact: true,
        }),
      })
      .screenshot({ path: join(evidence, 'record-content.png') })
  }
  await checkEventSearch({
    admin,
    db,
    ctx,
    keyId,
    upstream,
    bearer: formatApiKey(keyId, secret),
    base,
    view,
    owner: page,
    known,
    evidence,
  })
  const pagination = await checkEventPages({
    admin, db, page, viewer: view, base, upstream,
    appId: manifest.appId, ctx, event: known,
    bearer: formatApiKey(keyId, secret), grant, keyId, evidence,
    readerMigration: [initialReader.version, migration.version].map(v => String(v).padStart(3, '0')).join(' -> '),
  })
  if (evidence)
    await writeFile(
      join(evidence, 'snapshot-pages.json'),
      JSON.stringify(pagination, null, 2) + '\n',
    )
  await checkLane({
    account: {login: 'evidence.owner', password: pass},
    course,
    t,
    db,
    admin,
    ctx,
    keyId,
    upstream,
    bearer: formatApiKey(keyId, secret),
    view,
    owner: page,
    base,
    known,
    retain,
    evidence,
  })
  await checkLaneCatalogue({
    db, admin, ctx, keyId, upstream, bearer: formatApiKey(keyId, secret), view, owner: page, base, evidence,
    migration: {
      from: migration.previousVersion, to: migration.version,
      sameSnapshot: continued.snapshot.id === beforeUpgrade.snapshot.id,
      firstEventId: beforeUpgrade.items[0].eventId, nextEventId: continued.items[0].eventId,
    },
  })
  await checkNotifications({
    db, admin, ctx, appId: manifest.appId, keyId, upstream,
    bearer: formatApiKey(keyId, secret), view, viewerPass, owner: page, base,
    eventId: known.id, evidence,
  })
  await page.goto(base + '/events/' + bin.id)
  await opened.click()
  await page.getByRole('heading', { name: 'Содержимое · Hex' }).waitFor()
  assert.equal(await preview.textContent(), '0x' + 'ff'.repeat(4096))
  assert(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
  )
  await download(binary)
  await admin.query(
    "DELETE FROM control.principal_grants WHERE principal_id=$1 AND action='payload:read'",
    [keyId],
  )
  const forbidden = page.waitForResponse((r) =>
    r.url().includes('/content?signatureHash='),
  )
  await page.getByRole('button', { name: 'Скачать payload' }).click()
  const revokedDownloadStatus = (await forbidden).status()
  assert.equal(revokedDownloadStatus, 403)
  await page
    .getByText('Для этого действия нужны дополнительные права.', { exact: true })
    .waitFor()
  assert.equal(await preview.count(), 0)
  await grant('payload:read')
  await opened.click()
  await preview.waitFor()
  await admin.query(
    'UPDATE control.sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
    [ownerId],
  )
  const expired = page.waitForResponse((r) =>
    r.url().includes('/content?signatureHash='),
  )
  await page.getByRole('button', { name: 'Скачать payload' }).click()
  const expiredSessionStatus = (await expired).status()
  assert.equal(expiredSessionStatus, 401)
  await page.getByText('Сессия завершилась. Войдите, чтобы продолжить работу.').waitFor()
  assert.equal(await preview.count(), 0)
  if (evidence)
    await writeFile(
      join(evidence, 'result.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM',
          viewportWidth: 360,
          knownEventId: known.id,
          metadataPayloadBytes: meta.payloadBytes,
          metadataOnlyStatus,
          fixtureOccurrenceStates: meta.occurrences.map((o) => o.chainState).sort(),
          knownSchemaResult: meta.schemaResult,
          knownProducerAuthorization: meta.authorizationResult,
          previousEventId: known.id,
          textValidationReason: 'INVALID_SCHEMA',
          automaticContentRequests,
          textBytes: utf8.length,
          utf8PreviewBytes: prefix.length,
          selectedSignatureHash: altHash,
          invalidRecordBytes: binary.length,
          hexPreviewBytes: 4096,
          downloadedSha256: createHash('sha256').update(binary).digest('hex'),
          revokedDownloadStatus,
          expiredSessionStatus,
        },
        null,
        2,
      ) + '\n',
    )
  const publicationViewer = await login('metadata.viewer', viewerPass, known.id)
  try {
    const fixture = await recoveryFixture(manifest, envelope)
    const targets = await checkPublication({
      fixture,
      db,
      admin,
      ctx,
      base,
      page: publicationViewer,
      known,
      finalized,
      valid: validPublication,
      orphanPublicationId,
      envelope,
      retain,
      keyId,
      upstream,
      bearer: formatApiKey(keyId, secret),
      evidence,
    })
    const operator = await login('evidence.owner', pass, known.id)
    try {
      await checkRetrievalRetry({
        course,
        fixture,
        targets,
        operator,
        viewer: publicationViewer,
        base,
        reader,
        db,
        admin,
        ctx,
        manifest,
        evidence,
        controlKey,
      })
    } finally {
      await operator.close()
    }
  } finally {
    await publicationViewer.close()
  }
  await course.finish()
})
