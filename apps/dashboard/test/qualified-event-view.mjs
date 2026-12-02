// Read the browser's published draft from its original SQLite catalog and open the independent reader's evidence.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import pg from 'pg'
import { chromium } from 'playwright-core'
import { readApplication } from '@blobbus/config/files'
import { formatApiKey } from '@blobbus/config/api-key'
import { readerEvent, readerCheckpoint } from '@blobbus/config/reader-view'
import { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import {
  DraftCatalog,
  ProducerStore,
  openProducer,
  migrateProducer,
  DraftPages,
  JobServiceAuth,
  draftServer,
} from '../../demo-producer/dist/index.js'
import { Passwords } from '../dist/password.js'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { dashboardServer } from '../dist/server.js'
import { mountWeb } from '../dist/web.js'
async function viewerPage(
  t,
  { net, readerBase, owner, manifestDigest, catalogPath, initialPath },
) {
  const app = readApplication(
    join(net, 'dispatch-app.json'),
    manifestDigest,
    fileURLToPath(
      new URL('../../../packages/config/schemas/', import.meta.url),
    ),
  )
  const rw = new pg.Pool({ user: 'bb_test_control' }),
    auth = new pg.Pool({ user: 'bb_test_job_auth' })
  t.after(() => Promise.all([rw.end(), auth.end()]))
  const accounts = new DashboardAuth(
      rw,
      await Passwords.create(),
      randomBytes(32),
      app,
    ),
    pass = randomBytes(32).toString('hex')
  const users = new OwnerUsers(accounts, randomBytes(32)),
    adminPass = randomBytes(32).toString('hex')
  await accounts.bootstrap(
    {
      login: 'qualifier.owner',
      displayName: 'Владелец',
      appIds: [app.appId],
      scopes: ['events:read', 'jobs:read'],
    },
    adminPass,
  )
  const admin = await accounts.login(
    'qualifier.owner',
    adminPass,
    '127.0.0.1',
    undefined,
  )
  const viewer = await users.mutate(
    admin.token,
    admin.view.csrfToken,
    'CREATE',
    null,
    randomUUID(),
    {
      login: 'evidence.viewer',
      displayName: 'Проверка reader',
      role: 'viewer',
      initialPassword: pass,
      appIds: [app.appId],
      scopes: ['events:read', 'jobs:read'],
      reason: 'Чтение результата сетевого прогона',
    },
  )
  const actor = viewer.user.id
  const key = randomUUID(),
    secret = randomBytes(32)
  await owner.query(
    "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'reader metadata','local-demo')",
    [key, createHash('sha256').update(secret).digest(), actor],
  )
  for (const lane of app.lanes)
    await owner.query(
      "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,2) ON CONFLICT DO NOTHING",
      [
        key,
        Buffer.from(app.appId.slice(2), 'hex'),
        Buffer.from(lane.producer.slice(2), 'hex'),
        lane.producerEpoch,
      ],
    )
  const catalog = new DraftCatalog(
    new ProducerStore(openProducer(catalogPath), app, {
      pendingSignatureLimit: 64,
      requestedUnitsLimit: 1000000000n,
    }),
  )
  const token = randomBytes(32).toString('hex'),
    producer = draftServer(
      catalog,
      new DraftPages(catalog.db, randomBytes(32)),
      new JobServiceAuth(auth, token, app.appId, ['jobs:read']),
    )
  const privateBase = await producer.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    await producer.close()
    catalog.db.close()
  })
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((done) => probe.close(done))
  const base = 'http://127.0.0.1:' + port
  const bff = dashboardServer(
    accounts,
    new JobDraftClient(privateBase, token),
    base,
    users,
    true,
    new ReaderEventClient(readerBase, formatApiKey(key, secret), app),
  )
  await mountWeb(bff, 'local-demo', 'Приватная сеть Electra', true)
  await bff.listen({ host: '127.0.0.1', port })
  t.after(() => bff.close())
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH
      ? { executablePath: process.env.BB_CHROMIUM_PATH }
      : {}),
  })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 1366, height: 768 },
    locale: 'ru-RU',
  })
  page.setDefaultTimeout(10000)
  await page.goto(base + initialPath)
  await page.getByLabel('Логин', { exact: true }).fill('evidence.viewer')
  await page.getByLabel('Пароль', { exact: true }).fill(pass)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  return { page, base }
}
export async function readPublishedJob(
  t,
  { net, readerBase, owner, origin, receipt },
) {
  const { page, base } = await viewerPage(t, {
    net,
    readerBase,
    owner,
    manifestDigest: origin.manifestDigest,
    catalogPath: join(net, 'dispatch-producer.sqlite'),
    initialPath: '/jobs',
  })
  await page.getByRole('link', { name: /Синтетический расчёт GPU/ }).click()
  const pending = page.waitForResponse(
    (r) => r.url() === base + '/bff/v1/events/' + origin.eventId,
  )
  await page.getByRole('link', { name: 'Открыть событие в reader' }).click()
  const response = await pending
  assert.equal(response.status(), 200)
  const evidence = readerEvent.parse(await response.json())
  assert.equal(evidence.eventId, origin.eventId)
  assert.equal(evidence.verification, 'VALID')
  assert.equal(evidence.readyForDelivery, true)
  assert.equal(evidence.occurrences.length, 1)
  assert.equal(evidence.occurrences[0].transactionHash, '0x' + receipt.tx_hash)
  assert.equal(evidence.occurrences[0].blockHash, '0x' + receipt.block_hash)
  assert.equal(evidence.occurrences[0].availability, 'AVAILABLE')
  assert.equal(evidence.occurrences[0].chainState, 'FINALIZED')
  await page.getByText('FINALIZED', { exact: true }).waitFor()
  await page.screenshot({
    path: join(net, 'screens', 'sc-018-reader-event.png'),
    fullPage: true,
  })
  const result = JSON.parse(
    await readFile(join(net, 'consumer-job-ui.json'), 'utf8'),
  )
  await writeFile(
    join(net, 'job-reader-view.json'),
    JSON.stringify(
      {
        draftId: origin.draftId,
        event: evidence,
        consumerCommit: result.events[0].local_commit_id,
      },
      null,
      2,
    ) + '\n',
  )
}

export async function checkPrefixInBrowser(
  t,
  { net, readerBase, owner, baseline },
) {
  const catalogPath = join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'empty-catalog.sqlite')
  migrateProducer(catalogPath)
  const { page, base } = await viewerPage(t, {
    net,
    readerBase,
    owner,
    manifestDigest: baseline.manifestDigest,
    catalogPath,
    initialPath: '/events',
  })
  const id = baseline.checkpoints[0].checkpoint_id
  await page.getByLabel('Checkpoint ID', { exact: true }).fill(id)
  await mkdir(join(net, 'screens'), { recursive: true })
  async function capture(action, state, file) {
    const response = page.waitForResponse(
      (r) => r.url() === base + '/bff/v1/checkpoints/' + id,
    )
    await action()
    const r = await response
    assert.equal(r.status(), 200)
    const cp = readerCheckpoint.parse(await r.json())
    assert.equal(cp.checkpointId, id)
    assert.equal(cp.evidenceState, state)
    if (state === 'FINALIZED_UNRESOLVED') {
      assert.equal(cp.verifiedThroughSequence, '0')
      await page.getByText('С 1 по 10', { exact: true }).waitFor()
    } else {
      assert.equal(cp.verifiedThroughSequence, '10')
      await page
        .getByText('Полнота подтверждена до подписанной позиции', {
          exact: true,
        })
        .waitFor()
    }
    await page.screenshot({ path: join(net, 'screens', file), fullPage: true })
  }
  await capture(
    () => page.getByRole('button', { name: 'Проверить границу' }).click(),
    'FINALIZED_UNRESOLVED',
    'checkpoint-gap.png',
  )
  return () =>
    capture(
      () => page.getByRole('button', { name: 'Обновить', exact: true }).click(),
      'SATISFIED',
      'checkpoint-satisfied.png',
    )
}
