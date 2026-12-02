import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import process from 'node:process'
import pg from 'pg'
import { chromium } from 'playwright-core'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { DraftPages, JobServiceAuth, draftServer, migrateProducer } from '../../demo-producer/dist/index.js'
import { actor, catalog } from '../../demo-producer/test/draft-support.mjs'
import { manifest } from '../../demo-producer/test/support.mjs'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { dashboardServer } from '../dist/server.js'
import { listenDashboard } from '../dist/listen.js'
import { mountWeb } from '../dist/web.js'

const loseSetupResponse = process.env.BB_TEST_SETUP_LOST_RESPONSE === '1'
test(`browser creates the first administrator, ${loseSetupResponse ? 'recovers from a lost setup response through ordinary login' : 'signs in normally'}, preserves opt-in grants and handles a stale setup form`, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-setup-browser-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    control = new pg.Pool({ user: 'bb_test_control' }),
    producerAuth = new pg.Pool({ user: 'bb_test_job_auth' })
  t.after(() => Promise.all([owner.end(), control.end(), producerAuth.end()]))
  await migrateStore(owner, 'control')
  const auth = new DashboardAuth(control, await Passwords.create(), randomBytes(32), manifest)
  const users = new OwnerUsers(auth, randomBytes(32)), key = randomBytes(32)
  const file = join(directory, 'drafts.sqlite'); migrateProducer(file)
  const store = catalog(file), service = randomBytes(32).toString('hex')
  const producer = draftServer(store, new DraftPages(store.db, randomBytes(32)),
    new JobServiceAuth(producerAuth, service, manifest.appId, actor.scopes))
  const producerOrigin = await producer.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => { await producer.close(); store.db.close() })
  const reserve = createServer()
  await new Promise((resolve, reject) => { reserve.once('error', reject); reserve.listen(0, '127.0.0.1', resolve) })
  const port = reserve.address().port
  await new Promise((resolve) => reserve.close(resolve))
  const tail = process.env.BB_TEST_TAILSCALE_IP
  const origin = `http://${tail ?? '127.0.0.1'}:${port}`
  const localOrigin = `http://localhost:${port}`
  const browserOrigin = tail ? origin : localOrigin
  const api = dashboardServer(auth, new JobDraftClient(producerOrigin, service), origin, users, true,
    undefined, undefined, undefined, undefined, undefined, key, undefined, tail ? origin : undefined)
  await mountWeb(api, 'local-demo', 'BlobBus', true)
  await listenDashboard(api, tail ?? '127.0.0.1', port, Boolean(tail))
  t.after(() => api.close())
  const browser = await chromium.launch({ executablePath: process.env.BB_CHROMIUM_PATH, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--proxy-server=direct://', '--proxy-bypass-list=*'] })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1366, height: 950 } })
  const staleContext = await browser.newContext({ viewport: { width: 1100, height: 900 } })
  const page = await context.newPage(), stale = await staleContext.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const evidence = process.env.BB_SETUP_EVIDENCE_DIR
  const evidenceName = (name) => join(evidence, (loseSetupResponse ? 'lost-response-' : '') + name)
  if (evidence) await mkdir(evidence, { recursive: true })
  await Promise.all([page.goto(browserOrigin + '/jobs'), stale.goto((tail ? localOrigin : origin) + '/jobs')])
  await page.getByRole('heading', { name: 'Создайте администратора', exact: true }).waitFor()
  await stale.getByRole('heading', { name: 'Создайте администратора', exact: true }).waitFor()
  assert.equal(await page.getByLabel('Разрешить администратору отправлять задания').isChecked(), false)
  assert.equal(await page.getByText('HTTP без шифрования', { exact: false }).count(), 0)
  assert.equal(await page.getByText('Локальный стенд', { exact: false }).count(), 0)
  if (evidence) await page.screenshot({ path: evidenceName('first-admin.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 900 })
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true)
  if (evidence) await page.screenshot({ path: evidenceName('first-admin-mobile.png'), fullPage: true })
  await page.setViewportSize({ width: 1366, height: 950 })
  const password = randomBytes(20).toString('hex')
  async function fill(target, login) {
    await target.getByLabel('Имя администратора', { exact: true }).fill('Администратор BlobBus')
    await target.getByLabel('Логин', { exact: true }).fill(login)
    await target.getByLabel('Пароль', { exact: true }).fill(password)
    await target.getByLabel('Повторите пароль', { exact: true }).fill(password)
    await target.getByLabel('Код первоначальной настройки', { exact: true }).fill(key.toString('hex'))
  }
  const rejected = await page.request.post(browserOrigin + '/bff/v1/auth/setup', {
    headers: { origin: 'http://untrusted.example' }, data: {},
  })
  assert.equal(rejected.status(), 403)
  assert.equal((await rejected.json()).error.code, 'ORIGIN_DENIED')
  await fill(page, 'course.admin')
  await fill(stale, 'stale.admin')
  await page.getByLabel('Разрешить администратору отправлять задания').check()
  let setupRequests = 0
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === browserOrigin + '/bff/v1/auth/setup') setupRequests++
  })
  if (loseSetupResponse) await page.route('**/bff/v1/auth/setup', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    // The real server commits the account. Only delivery of its response fails.
    const response = await route.fetch()
    assert.equal(response.status(), 201)
    await route.abort('failed')
  })
  await page.getByRole('button', { name: 'Создать администратора и войти', exact: true }).click()
  if (loseSetupResponse) {
    await page.getByText('Ответ сервера не получен. Аккаунт уже мог быть создан. Перейдите ко входу и используйте указанные данные.', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Создать администратора и войти', exact: true }).count(), 0)
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM control.users WHERE role='owner'")).rows[0].n, 1)
    await page.getByRole('button', { name: 'Перейти ко входу', exact: true }).click()
    assert.equal(await page.getByLabel('Логин', { exact: true }).inputValue(), 'course.admin')
    assert.equal(await page.getByLabel('Пароль', { exact: true }).inputValue(), '')
    await page.getByLabel('Пароль', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
  }
  await page.waitForFunction(async () => (await globalThis.fetch('/bff/v1/auth/session')).status === 200)
  await page.getByRole('heading', { name: 'Создайте администратора', exact: true }).waitFor({ state: 'hidden' })
  await page.locator('nav').first().waitFor({ state: 'visible' })
  const identity = await page.evaluate(async () => (await globalThis.fetch('/bff/v1/auth/session')).json())
  assert.equal(identity.login, 'course.admin')
  assert.equal(identity.role, 'owner')
  assert.deepEqual(identity.appIds, [manifest.appId])
  assert.ok(identity.jobGrants.length > 0)
  for (const grant of identity.jobGrants) for (const stream of grant.streamIds) for (const serviceClass of grant.serviceClasses)
    assert.equal(manifest.authorizesLane(grant.producer, grant.producerEpoch, stream, serviceClass), true)
  assert.equal((await api.inject('/bff/v1/auth/setup')).json().state, 'COMPLETE')
  if (evidence) await page.screenshot({ path: evidenceName('after-admin-created.png'), fullPage: true })
  if (tail) {
    // HTTP on the tailnet is a non-secure browser context. Submit a real
    // idempotent command here to catch accidental use of crypto.randomUUID.
    assert.equal(await page.evaluate(() => globalThis.isSecureContext), false)
    await page.getByRole('link', { name: 'Новое задание', exact: true }).click()
    await page.getByLabel('Название', { exact: true }).fill('Проверка доступа через Tailscale')
    await page.getByLabel('Исполнитель', { exact: true }).fill('gpu-01')
    await page.getByLabel('Входной файл расчёта').setInputFiles({
      name: 'input.txt', mimeType: 'text/plain', buffer: Buffer.from('abc'),
    })
    await page.getByText('Контрольная сумма готова', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click()
    await page.getByRole('heading', { name: 'Проверка доступа через Tailscale', exact: true }).waitFor()
    await page.reload()
    await page.getByRole('heading', { name: 'Проверка доступа через Tailscale', exact: true }).waitFor()
  }
  await stale.getByRole('button', { name: 'Создать администратора и войти', exact: true }).click()
  await stale.getByText('Администратор уже создан в другом окне. Перейдите ко входу.', { exact: true }).waitFor()
  await stale.getByRole('button', { name: 'Перейти ко входу', exact: true }).click()
  assert.equal(await stale.getByLabel('Логин', { exact: true }).inputValue(), 'stale.admin')
  assert.equal(await stale.getByLabel('Пароль', { exact: true }).inputValue(), '')
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM control.users WHERE role='owner'")).rows[0].n, 1)
  await page.evaluate(async (csrf) => {
    const response = await globalThis.fetch('/bff/v1/auth/logout', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: '{}' })
    if (response.status !== 204) throw new Error('LOGOUT_FAILED')
  }, identity.csrfToken)
  await page.reload()
  await page.getByRole('heading', { name: 'Вход в систему', exact: true }).waitFor()
  if (evidence) await page.screenshot({ path: evidenceName('login.png'), fullPage: true })
  assert.deepEqual(errors, [])
  assert.equal(setupRequests, 1)
  if (evidence) await writeFile(evidenceName('initial-setup-browser-evidence.json'), JSON.stringify({
    recordedAt: new Date().toISOString(), browser: browser.version(), source: 'REAL_POSTGRES_BFF_CHROMIUM',
    setupDefaultPublishing: false, explicitPublishingEnabled: true, normalSessionCreated: true,
    ownerCount: 1, staleSetupRejected: true, staleLoginPreserved: true,
    setupResponseLost: loseSetupResponse, setupRequests, noBootstrapRetry: true,
    loginAfterCompletion: true, mobileReflow: true, pageErrors: errors,
  }, null, 2) + '\n')
})
