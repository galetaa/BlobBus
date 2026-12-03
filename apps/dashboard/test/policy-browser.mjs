import { courseCaptures } from './course-captures.mjs'
import { checkPolicyMoney } from './policy-money.mjs'
import { checkPolicyNavigation } from './policy-navigation.mjs'
import { qualifyOperatorRunbooks } from './ops-runbooks.mjs'
import { flushNetwork } from '../../publisher/test/flush-network.mjs'
import {
  provisionSender,
  claimSender,
} from '../../publisher/dist/sender-account.js'
import { dispatchTick } from '../../publisher/dist/dispatch-worker.js'
import { DispatchStore } from '../../publisher/dist/dispatch-store.js'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import pg from 'pg'
import { chromium } from 'playwright-core'
import { migrateStore } from '@blobbus/db/migrations'
import {
  admissionPolicy,
  defaultPolicy,
} from '@blobbus/config/admission-policy'
import { formatApiKey } from '@blobbus/config/api-key'
import { createHash } from 'node:crypto'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import {
  manifest,
  envelope,
  signer,
} from '../../demo-producer/test/support.mjs'
import {
  hashEvent,
  hashPayload,
} from '../../../packages/protocol/dist/index.js'
import { AdmissionStore } from '../../publisher/dist/admission.js'
import {
  provisionContext,
  loadRuntimePolicy,
} from '../../publisher/dist/policy.js'
import { publisherServer } from '../../publisher/dist/server.js'
import { ApiKeyAuth } from '../../publisher/dist/auth.js'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { dashboardServer } from '../dist/server.js'
import { mountWeb } from '../dist/web.js'

test('Migrated policy, live admissions, scoped current-policy API and mobile browser', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    db = new pg.Pool({ user: 'bb_test_publisher' }),
    control = new pg.Pool({ user: 'bb_test_control' }),
    intake = new pg.Pool({ user: 'bb_test_intake_auth' })
  t.after(() => Promise.all([owner, db, intake, control].map((p) => p.end())))
  await migrateStore(owner, 'control')
  await migrateStore(owner, 'publisher', 13)
  const bootstrap = admissionPolicy(manifest, defaultPolicy)
  const args = [
    String(manifest.domain.chainId),
    Buffer.from(manifest.domain.verifyingContract.slice(2), 'hex'),
    Buffer.from(manifest.appId.slice(2), 'hex'),
  ]
  const ctx = (
    await owner.query(
      'INSERT INTO publisher.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES($1,$2,$3,0,1) RETURNING id',
      args,
    )
  ).rows[0].id
  await owner.query(
    'INSERT INTO publisher.admission_counters(context_id,urgency_tokens,refill_at,config_digest,policy_version) VALUES($1,200,now(),$2,1)',
    [ctx, Buffer.from(bootstrap.digest, 'hex')],
  )
  const beforeMoney = await migrateStore(owner, 'publisher', 15)
  const oldBudget = await owner.query(
    `WITH account AS (
    INSERT INTO publisher.signer_accounts(chain_id,address,initial_nonce,next_nonce) VALUES($1,$2,0,0) RETURNING id,chain_id)
    INSERT INTO publisher.sender_budgets(context_id,account_id,chain_id,total_wei)
    SELECT $3,id,chain_id,1 FROM account RETURNING account_id`,
    [
      String(manifest.domain.chainId),
      Buffer.from(signer.address.slice(2), 'hex'),
      ctx,
    ],
  )
  const moneyUpgrade = await migrateStore(owner, 'publisher', 16)
  const runtimeUpgrade = await migrateStore(owner, 'publisher')
  const upgrade = {
    previousVersion: beforeMoney.previousVersion,
    version: runtimeUpgrade.version,
    applied:
      beforeMoney.applied + moneyUpgrade.applied + runtimeUpgrade.applied,
  }

  const store = new AdmissionStore(db, ctx, manifest, bootstrap)
  const before = await store.admit(envelope)
  assert.equal(before.policyVersion, 1)
  const candidate = admissionPolicy(manifest, {
    ...defaultPolicy,
    version: 2,
    standardMs: 91000,
  })
  await assert.rejects(
    provisionContext(owner, manifest, candidate, '0'),
    /DEPLOYMENT_POLICY_MISMATCH/,
  )
  assert.equal(await provisionContext(owner, manifest, bootstrap, '0'), ctx)
  const key = randomBytes(32).toString('hex')
  const publisher = publisherServer(store, new ApiKeyAuth(intake), 100, key)
  const upstream = await publisher.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => publisher.close())
  const route = '/v1/control/policy-versions/current?appId=' + manifest.appId
  assert.equal((await publisher.inject({ url: route })).statusCode, 401)
  const auth = new DashboardAuth(
    control,
    await Passwords.create(),
    randomBytes(32),
    manifest,
  )
  const password = randomBytes(24).toString('hex')
  const actorId = await auth.bootstrap(
    {
      login: 'policy.reader',
      displayName: 'Оператор политики',
      appIds: [manifest.appId],
      scopes: ['config:read', 'scheduler:operate', 'operations:read'],
    },
    password,
  )
  const keyId = randomUUID(),
    machineSecret = randomBytes(32)
  await owner.query(
    "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'policy read','local-demo')",
    [keyId, createHash('sha256').update(machineSecret).digest(), actorId],
  )
  const machine = {
    authorization: 'Bearer ' + formatApiKey(keyId, machineSecret),
  }
  assert.equal(
    (await publisher.inject({ url: route, headers: machine })).statusCode,
    403,
  )
  await owner.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'config:read',$3,$4,$5)",
    [
      keyId,
      args[2],
      Buffer.from(envelope.producer.slice(2), 'hex'),
      envelope.producerEpoch,
      envelope.serviceClass,
    ],
  )
  assert.equal(
    (await publisher.inject({ url: route, headers: machine })).statusCode,
    200,
  )
  const actor = await auth.login(
    'policy.reader',
    password,
    '127.0.0.1',
    undefined,
  )
  const serviceHeaders = {
    authorization: 'Bearer ' + key,
    'x-bb-session': actor.token,
  }
  assert.equal(
    (await publisher.inject({ url: route, headers: serviceHeaders }))
      .statusCode,
    200,
  )
  const runtimePath = '/v1/control/runtime?appId=' + manifest.appId
  const initialRuntime = (
    await publisher.inject({ url: runtimePath, headers: serviceHeaders })
  ).json()
  assert.deepEqual(
    Object.keys(initialRuntime).sort(),
    ['appId', 'revision', 'intakePaused', 'dispatchPaused'].sort(),
  )
  const controlBody = {
    appId: manifest.appId,
    target: 'both',
    expectedRevision: initialRuntime.revision,
    reason: 'Проверка доступа',
  }
  const changeRuntime = (headers, action = 'pause') =>
    publisher.inject({
      method: 'POST',
      url: '/v1/control/runtime/' + action,
      headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: controlBody,
    })
  assert.equal((await changeRuntime(machine)).statusCode, 403)
  assert.equal((await changeRuntime({})).statusCode, 401)
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = reserve.address().port
  await new Promise((r) => reserve.close(r))
  const base = 'http://127.0.0.1:' + port
  const gateway = dashboardServer(
    auth,
    new JobDraftClient('http://127.0.0.1:1', randomBytes(32).toString('hex')),
    base,
    new OwnerUsers(auth, randomBytes(32)),
    true,
    undefined,
    undefined,
    undefined,
    new PublisherPolicyClient(upstream, key, manifest.appId),
  )
  await mountWeb(gateway, 'local-demo', 'Проверка политики', true)
  await gateway.listen({ host: '127.0.0.1', port })
  t.after(() => gateway.close())
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH
      ? { executablePath: process.env.BB_CHROMIUM_PATH }
      : {}),
  })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 360, height: 800 },
    locale: 'ru-RU',
  })
  await page.goto(base + '/streams/policy')
  await page.getByLabel('Логин', { exact: true }).fill('policy.reader')
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('heading', { name: 'Версия 1', exact: true }).waitFor()
  const history =
    '/v1/control/policy-versions?appId=' + manifest.appId + '&limit=1'
  const reason = page.getByLabel('Причина изменения', { exact: true })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const session = await (await page.request.get(base + '/bff/v1/auth/session')).json()
  const commandStorage = ['bb-policy-command', session.userId, session.authRevision, manifest.appId].join('/')
  const createDraft = button('Создать черновик на основе версии 1')
  const policyCommandCount = async () => (await db.query(
    'SELECT count(*)::int AS n FROM publisher.policy_commands WHERE context_id=$1', [ctx],
  )).rows[0].n
  const beforeStorageRecovery = await policyCommandCount()
  const readStored = () => page.evaluate((key) => globalThis.sessionStorage.getItem(key), commandStorage)
  await page.evaluate((key) => globalThis.sessionStorage.setItem(key, '{corrupt-command'), commandStorage)
  await page.reload()
  const recovery = page.getByRole('region', { name: 'Восстановление команды политики' })
  await recovery.getByRole('alert').waitFor()
  assert.equal(await createDraft.isDisabled(), true)
  assert.equal(await readStored(), '{corrupt-command')
  page.once('dialog', (dialog) => dialog.dismiss())
  await button('Сбросить повреждённую запись').click()
  assert.equal(await readStored(), '{corrupt-command')
  // An old reset confirmation must not delete bytes replaced meanwhile.
  await page.evaluate((key) => globalThis.sessionStorage.setItem(key, '{newer-corrupt-command'), commandStorage)
  page.once('dialog', (dialog) => dialog.accept())
  await button('Сбросить повреждённую запись').click()
  assert.equal(await readStored(), '{newer-corrupt-command')
  assert.equal(await createDraft.isDisabled(), true)
  page.once('dialog', (dialog) => dialog.accept())
  await button('Сбросить повреждённую запись').click()
  await recovery.waitFor({ state: 'detached' })
  assert.equal(await readStored(), null)
  assert.equal(await createDraft.isDisabled(), false)
  await page.addInitScript(() => {
    const original = globalThis.Storage.prototype.getItem
    globalThis.Storage.prototype.getItem = function (key) {
      if (globalThis.window.name === 'bb-policy-storage-denied' && key.startsWith('bb-policy-command/'))
        throw new globalThis.DOMException('Storage is unavailable', 'SecurityError')
      return original.call(this, key)
    }
  })
  await page.evaluate(() => { globalThis.window.name = 'bb-policy-storage-denied' })
  await page.reload()
  await recovery.getByRole('alert').filter({ hasText: 'Нет доступа' }).waitFor()
  assert.equal(await createDraft.isDisabled(), true)
  assert.equal(await button('Сбросить повреждённую запись').count(), 0)
  await button('Повторить чтение команды').click()
  assert.equal(await createDraft.isDisabled(), true)
  await page.evaluate(() => { globalThis.window.name = '' })
  await button('Повторить чтение команды').click()
  await recovery.waitFor({ state: 'detached' })
  assert.equal(await createDraft.isDisabled(), false)
  assert.equal(await policyCommandCount(), beforeStorageRecovery)
  await reason.fill('Подготовка изменения срока')
  await button('Создать черновик на основе версии 1').click()
  await page
    .getByRole('heading', { name: 'Редактирование черновика' })
    .waitFor()
  const checkSavedNavigation = await checkPolicyNavigation(page, { evidenceDir: process.env.BB_POLICY_EVIDENCE })
  const budgetPath = '/v1/control/sender-budget?appId='
  const readBudget = (appId, headers) =>
    publisher.inject({ url: budgetPath + appId, headers })
  assert.equal((await readBudget(manifest.appId, {})).statusCode, 401)
  assert.equal(
    (await readBudget('0x' + 'ff'.repeat(32), machine)).statusCode,
    403,
  )
  const extraQuery = await readBudget(
    manifest.appId + '&fields=raw_transaction',
    serviceHeaders,
  )
  assert.equal(extraQuery.statusCode, 400)
  const unbound = await readBudget(manifest.appId, machine)
  assert.equal(unbound.statusCode, 200)
  assert.deepEqual(unbound.json(), { appId: manifest.appId, budget: null })
  const oldPage = (
    await publisher.inject({ url: history, headers: serviceHeaders })
  ).json()
  assert.equal(oldPage.items[0].state, 'DRAFT')
  assert(oldPage.nextCursor)
  assert.equal(
    (await publisher.inject({ url: history, headers: machine })).json()
      .totalMatched,
    '1',
  )
  assert.equal(
    (
      await publisher.inject({
        url: '/v1/control/policy-versions/2?appId=' + manifest.appId,
        headers: machine,
      })
    ).statusCode,
    404,
  )
  await page.getByLabel('Стандартный срок, мс', { exact: true }).fill('91000')
  await reason.fill('Стандартный срок 91 секунда')
  const saved = page.waitForResponse(
    (r) =>
      r.url().endsWith('/bff/v1/policy-versions/2') &&
      r.request().method() === 'PATCH',
  )
  await button('Сохранить черновик').click()
  const edited = await saved
  assert.equal(edited.status(), 202)
  const editKey = edited.request().headers()['idempotency-key'],
    editBody = edited.request().postDataJSON()
  const patch = async (payload, key) =>
    publisher.inject({
      method: 'PATCH',
      url: '/v1/control/policy-versions/2',
      headers: { ...serviceHeaders, 'idempotency-key': key },
      payload,
    })
  await page.getByText('2', { exact: true }).first().waitFor()
  await checkSavedNavigation()
  assert.equal(
    (
      await patch(
        {
          ...editBody,
          changes: { registry: manifest.domain.verifyingContract },
        },
        randomUUID(),
      )
    ).statusCode,
    400,
  )
  assert.equal(
    (await patch({ ...editBody, reason: 'Другой запрос' }, editKey)).statusCode,
    409,
  )
  assert.equal(
    (await patch({ ...editBody, reason: 'Устаревшая ревизия' }, randomUUID()))
      .statusCode,
    409,
  )
  const replay = await patch(editBody, editKey)
  assert.equal(replay.statusCode, 200)
  assert.equal(replay.json().operationId, (await edited.json()).operationId)
  await reason.fill('Проверка на текущей очереди')
  await button('Проверить политику').click()
  await page.getByRole('heading', { name: 'Проверка очереди' }).waitFor()
  assert.equal((await store.activePolicy()).policy.version, 1)
  assert.equal(
    (await patch({ ...editBody, expectedRevision: '3' }, randomUUID())).json()
      .error.code,
    'POLICY_IMMUTABLE',
  )
  const stale = await publisher.inject({
    method: 'POST',
    url: '/v1/control/policy-versions/2/activate',
    headers: { ...serviceHeaders, 'idempotency-key': randomUUID() },
    payload: {
      appId: manifest.appId,
      expectedRevision: '3',
      expectedActiveVersion: 999,
      reason: 'Проверка конфликта',
    },
  })
  assert.equal(stale.statusCode, 409)
  const course = courseCaptures('policy', browser, manifest)
  await course.step(
    'SC-021',
    'owner',
    page.getByRole('heading', { name: 'Проверка очереди' }),
    'Проверка новой версии политики на очереди до её активации.',
    { policyVersion: 2 },
  )
  const dir = process.env.BB_POLICY_EVIDENCE
  if (dir) {
    await mkdir(dir, { recursive: true })
    await page.screenshot({ path: join(dir, 'validation.png'), fullPage: true })
  }
  await reason.fill('Проверка смены срока')
  let issued
  await page.route(
    '**/bff/v1/policy-versions/2/activate',
    async (route) => {
      issued = (await (await route.fetch()).json()).operationId
      await route.abort('failed')
    },
    { times: 1 },
  )
  await button('Активировать версию 2').click()
  await button('Повторить прежнюю команду').waitFor()
  await page.reload()
  await button('Повторить прежнюю команду').click()
  await page.getByText('Действует', { exact: true }).waitFor()
  assert(issued)
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM publisher.policy_commands WHERE action='activate' AND context_id=$1",
        [ctx],
      )
    ).rows[0].n,
    1,
  )
  const oldNext = await publisher.inject({
    url: '/v1/control/policy-versions?cursor=' + oldPage.nextCursor,
    headers: serviceHeaders,
  })
  assert.equal(oldNext.statusCode, 200)
  assert.equal(oldNext.json().items[0].state, 'ACTIVE')
  assert.equal(
    (await publisher.inject({ url: history, headers: serviceHeaders })).json()
      .items[0].state,
    'ACTIVE',
  )
  assert.equal(
    (await publisher.inject({ url: '/health/ready' })).statusCode,
    200,
  )
  await assert.rejects(
    db.query(
      'UPDATE publisher.policy_versions SET document=$1 WHERE context_id=$2',
      [JSON.stringify(defaultPolicy), ctx],
    ),
    /permission denied/,
  )
  assert.equal(await provisionContext(owner, manifest, bootstrap, '0'), ctx)
  await assert.rejects(
    loadRuntimePolicy(db, ctx, manifest, candidate),
    /CONTEXT_MISMATCH/,
  )
  const repeated = await store.admit(envelope)
  assert.deepEqual(repeated, { ...before, result: 'DUPLICATE' })
  const next = {
    ...envelope,
    sequence: '2',
    previousEventId: before.eventId,
    serviceClass: 2,
  }
  next.expectedEventId = hashEvent(manifest.domain, {
    ...next,
    producerEpoch: BigInt(next.producerEpoch),
    createdAtMs: BigInt(next.createdAtMs),
    sequence: 2n,
    payloadHash: hashPayload(Buffer.from(next.payload.slice(2), 'hex')),
  })
  next.signature = await signer.sign({ hash: next.expectedEventId })
  const admitted = await store.admit(next)
  assert.equal(admitted.policyVersion, 2)
  assert.equal(
    Date.parse(admitted.deadlineAt) - Date.parse(admitted.acceptedAt),
    91000,
  )
  await page.getByRole('button', { name: 'Обновить', exact: true }).click()
  await page.getByRole('heading', { name: 'Версия 2', exact: true }).waitFor()
  await page.getByText('91000 мс', { exact: true }).waitFor()
  const data = await (
    await page.request.get(base + '/bff/v1/policy-versions/current')
  ).json()
  assert.equal(data.configDigest, candidate.digest)
  assert.equal(data.revision, '4')
  await course.step(
    'SC-022',
    'owner',
    page.getByRole('heading', { name: 'Версия 2', exact: true }),
    'После активации стандартный срок новой версии равен 91 секунде. Ранее принятое событие сохраняет свой срок.',
    { policyVersion: 2, revision: data.revision },
  )
  assert(
    await page.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  )
  if (dir) {
    await mkdir(dir, { recursive: true })
    await page.screenshot({
      path: join(dir, 'current-policy.png'),
      fullPage: true,
    })
  }
  const submit = (method, url, body) =>
    publisher.inject({
      method,
      url: '/v1/control/policy-versions' + url,
      headers: { ...serviceHeaders, 'idempotency-key': randomUUID() },
      payload: {
        appId: manifest.appId,
        reason: 'Проверка конкуренции',
        ...body,
      },
    })
  async function completed(res) {
    assert.equal(res.statusCode, 202)
    for (let i = 0; i < 100; i++) {
      const status = await publisher.inject({
        url: res.json().statusUrl,
        headers: serviceHeaders,
      })
      assert.equal(status.statusCode, 200)
      if (status.json().status !== 'PENDING') {
        assert.equal(status.json().status, 'SUCCEEDED')
        return status.json()
      }
      await delay(50)
    }
    assert.fail('Policy command remained pending')
  }
  const third = await completed(
    await submit('POST', '', {
      baseVersion: 2,
      expectedRevision: '4',
      changes: { globalCap: 1 },
    }),
  )
  const competing = await Promise.all(
    [10000, 11000].map((urgentMs) =>
      submit('PATCH', '/' + third.version, {
        expectedRevision: '1',
        changes: { urgentMs },
      }),
    ),
  )
  assert.deepEqual(competing.map((r) => r.statusCode).sort(), [202, 409])
  await completed(competing.find((r) => r.statusCode === 202))
  await completed(
    await submit('POST', '/' + third.version + '/validate', {
      expectedRevision: '2',
      simulationWindow: {
        from: '2000-01-01T00:00:00Z',
        to: '2000-01-02T00:00:00Z',
      },
    }),
  )
  const validated = (
    await publisher.inject({
      url:
        '/v1/control/policy-versions/' +
        third.version +
        '?appId=' +
        manifest.appId,
      headers: serviceHeaders,
    })
  ).json()
  assert.equal(validated.validationReport.backlogEvents, 2)
  assert.equal(validated.validationReport.selectedEvents, 0)
  assert.equal(validated.validationReport.globalCapExceeded, true)
  assert.equal((await store.activePolicy()).policy.version, 2)
  const network = flushNetwork(manifest)
  network.payer = signer.address.toLowerCase()
  const payerId = await provisionSender(
    owner,
    ctx,
    network.payer,
    '0',
    '1',
    network.fees,
  )
  const lease = await claimSender(db, payerId, randomUUID(), 120000)
  assert.equal(payerId, oldBudget.rows[0].account_id)
  await page.goto(base + '/streams/dispatch')
  const why = page.getByLabel('Причина проверки')
  await why.fill('Сверка с доступным бюджетом')
  const path = '/bff/v1/scheduler/flush'
  let acceptedFlush
  await page.route(
    '**' + path,
    async (route) => {
      const response = await route.fetch()
      assert.equal(response.status(), 202)
      acceptedFlush = await response.json()
      await route.abort('failed')
    },
    { times: 1 },
  )
  await button('Проверить отправку сейчас').click()
  await button('Уточнить результат проверки').waitFor()
  for (let i = 0; !acceptedFlush && i < 160; i++) await delay(25)
  assert.equal(acceptedFlush.status, 'PENDING')
  const blocked = await dispatchTick(
    new DispatchStore(db, ctx, manifest, (await store.activePolicy()).digest),
    lease,
    network,
  )
  assert.deepEqual(blocked, {
    state: 'BLOCKED',
    reason: 'BUDGET_EXHAUSTED',
    calldata: 'BUDGET_EXHAUSTED',
    blob: 'BUDGET_EXHAUSTED',
  })
  await page.reload()
  await page
    .getByText(/Отправка заблокирована. Исчерпан доступный бюджет/)
    .waitFor()
  await course.step(
    'SC-023',
    'owner',
    page.getByText(/Отправка заблокирована. Исчерпан доступный бюджет/),
    'Повторная проверка отправки завершилась с указанием причины. Бюджет исчерпан.',
    { result: 'BLOCKED', reason: 'BUDGET_EXHAUSTED' },
  )
  const durable = (
    await db.query(
      'SELECT id,result FROM publisher.scheduler_flushes WHERE context_id=$1',
      [ctx],
    )
  ).rows
  assert.deepEqual(durable, [
    { id: acceptedFlush.operationId, result: blocked },
  ])
  const {
    rows: [money],
  } = await db.query(
    `SELECT a.next_nonce,b.reserved_wei,b.finalized_wei,
    (SELECT count(*)::int FROM publisher.nonce_families WHERE signer_account_id=a.id) AS families
    FROM publisher.signer_accounts a JOIN publisher.sender_budgets b ON b.account_id=a.id WHERE a.id=$1`,
    [payerId],
  )
  assert.deepEqual(money, {
    next_nonce: '0',
    reserved_wei: '0',
    finalized_wei: '0',
    families: 0,
  })
  const deniedFlush = await publisher.inject({
    method: 'POST',
    url: '/v1/control/scheduler/flush',
    headers: { ...machine, 'idempotency-key': randomUUID() },
    payload: {
      appId: manifest.appId,
      expectedRevision: '2',
      reason: 'Проверка области доступа',
    },
  })
  assert.equal(deniedFlush.statusCode, 403)
  if (dir)
    await page.screenshot({
      path: join(dir, 'scheduler-flush.png'),
      fullPage: true,
    })
  await checkPolicyMoney({
    base,
    page,
    store,
    owner,
    ctx,
    db,
    lease,
    network,
    payerId,
    manifest,
    signer,
    next,
    admitted,
    completed,
    submit,
    dir,
  })
  const {
    rows: [checked],
  } = await db.query(
    'SELECT attempt_id,id FROM publisher.attempt_reconciles WHERE context_id=$1 ORDER BY submitted_at DESC LIMIT 1',
    [ctx],
  )
  await qualifyOperatorRunbooks({ base, token: actor.token, actorId, auth, manifest, attemptId: checked.attempt_id })
  await owner.query(
    `INSERT INTO control.users(login,normalized_login,display_name,password_hash,password_parameters,role,status,app_ids,scopes)
    SELECT 'attempt.viewer','attempt.viewer','Просмотр отправок',password_hash,password_parameters,'viewer','ACTIVE',app_ids,ARRAY['operations:read']
    FROM control.users WHERE id=$1`,
    [actorId],
  )
  async function observerHeaders() {
    const identity = await auth.login(
      'attempt.viewer',
      password,
      '127.0.0.1',
      undefined,
    )
    return { ...serviceHeaders, 'x-bb-session': identity.token }
  }
  const observer = await observerHeaders()
  const inspect =
    '/v1/attempts/' + checked.attempt_id + '?appId=' + manifest.appId
  const statusRoute = '/v1/control/operations/' + checked.id
  assert.equal(
    (await publisher.inject({ url: inspect, headers: observer })).statusCode,
    200,
  )
  assert.equal(
    (await publisher.inject({ url: statusRoute, headers: observer })).json()
      .operationId,
    checked.id,
  )
  const selectedAttempt = await publisher.inject({
    url: '/v1/attempts/' + checked.attempt_id.toUpperCase(),
    headers: observer,
  })
  assert.equal(selectedAttempt.statusCode, 200)
  const batchPath = '/v1/batches/' + selectedAttempt.json().batchId
  assert.equal(
    (await publisher.inject({ url: batchPath, headers: observer })).statusCode,
    200,
  )
  assert.equal(
    (
      await publisher.inject({
        url: batchPath + '?appId=0x' + 'ab'.repeat(32),
        headers: observer,
      })
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await publisher.inject({
        url: '/v1/batches/' + randomUUID(),
        headers: observer,
      })
    ).statusCode,
    404,
  )
  const batchId = selectedAttempt.json().batchId
  const {
    rows: [originalBatch],
  } = await db.query(
    `SELECT b.batch_bytes,b.batch_hash,s.signature FROM publisher.batches b
    JOIN publisher.batch_members m ON m.batch_id=b.id AND m.record_index=0
    JOIN publisher.event_signatures s ON s.id=m.signature_id WHERE b.id=$1`,
    [batchId],
  )
  const viewBatch = async () =>
    (await publisher.inject({ url: batchPath, headers: observer })).json()
  const replaceCopy = async (bytes, hash) =>
    owner.query(
      'UPDATE publisher.batches SET batch_bytes=$1,batch_hash=$2 WHERE id=$3',
      [bytes, hash, batchId],
    )
  const digest = (bytes) => Buffer.from(hashPayload(bytes).slice(2), 'hex')
  const invalid = Buffer.from(originalBatch.batch_bytes)
  const offset = invalid.indexOf(originalBatch.signature)
  assert(offset >= 0)
  invalid.fill(0, offset, offset + originalBatch.signature.length)
  try {
    await replaceCopy(invalid, originalBatch.batch_hash)
    const corrupt = await viewBatch()
    assert.equal(corrupt.availability, 'CORRUPT')
    assert.equal(corrupt.verificationPending, true)
    assert(!Object.hasOwn(corrupt, 'batchStatus'))
    await replaceCopy(invalid, digest(invalid))
    const mixed = await viewBatch()
    assert.equal(mixed.availability, 'AVAILABLE')
    assert.equal(mixed.batchStatus, 'PARTIALLY_VALID')
    assert.deepEqual(
      mixed.members.map((m) => m.recordResult),
      ['INVALID_SIGNATURE', 'VALID'],
    )
    const malformed = Buffer.from(originalBatch.batch_bytes)
    malformed[0] ^= 255
    await replaceCopy(malformed, digest(malformed))
    const structural = await viewBatch()
    assert.equal(structural.batchStatus, 'STRUCTURE_INVALID')
    assert(!structural.members.some((m) => Object.hasOwn(m, 'recordResult')))
  } finally {
    await replaceCopy(originalBatch.batch_bytes, originalBatch.batch_hash)
  }
  const mutate = {
    method: 'POST',
    url: '/v1/control/attempts/' + checked.attempt_id + '/reconcile',
    payload: {
      appId: manifest.appId,
      expectedRevision: '1',
      reason: 'Проверка роли',
    },
  }
  for (const headers of [observer, machine]) {
    assert.equal(
      (
        await publisher.inject({
          ...mutate,
          headers: { ...headers, 'idempotency-key': randomUUID() },
        })
      ).statusCode,
      403,
    )
  }
  await owner.query(
    "UPDATE control.users SET app_ids='{}' WHERE login='attempt.viewer'",
  )
  assert.equal(
    (await publisher.inject({ url: inspect, headers: observer })).statusCode,
    401,
  )
  const outside = await observerHeaders()
  assert.equal(
    (await publisher.inject({ url: batchPath, headers: outside })).statusCode,
    403,
  )
  assert.equal(
    (await publisher.inject({ url: inspect, headers: outside })).statusCode,
    403,
  )
  assert.equal(
    (await publisher.inject({ url: statusRoute, headers: outside })).statusCode,
    403,
  )
  await migrateStore(owner, 'reader')
  const cli = fileURLToPath(
    new URL('../../../packages/ops/src/recovery-cli.ts', import.meta.url),
  )
  const restored = JSON.parse(
    (
      await promisify(execFile)(process.execPath, [cli, 'postgres', 'drill'], {
        env: { ...process.env, PGUSER: 'bb_test_migrator' },
        timeout: 60000,
      })
    ).stdout,
  )
  assert.equal(restored.state, 'PASSED')
  await owner.query("UPDATE control.users SET scopes='{}' WHERE id=$1", [
    actorId,
  ])
  assert.equal(
    (await publisher.inject({ url: route, headers: serviceHeaders }))
      .statusCode,
    401,
  )
  const denied = await auth.login(
    'policy.reader',
    password,
    '127.0.0.1',
    undefined,
  )
  assert.equal(
    (
      await publisher.inject({
        url: route,
        headers: { ...serviceHeaders, 'x-bb-session': denied.token },
      })
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await changeRuntime(
        { ...serviceHeaders, 'x-bb-session': denied.token },
        'resume',
      )
    ).statusCode,
    403,
  )
  // A viewer with the scheduler scope still lacks the required role.
  await owner.query(
    "UPDATE control.users SET role='viewer',scopes=ARRAY['scheduler:operate','config:read'] WHERE id=$1",
    [actorId],
  )
  const viewer = await auth.login(
    'policy.reader',
    password,
    '127.0.0.1',
    undefined,
  )
  const viewerHeaders = { ...serviceHeaders, 'x-bb-session': viewer.token }
  assert.equal(
    (await publisher.inject({ url: route, headers: viewerHeaders })).statusCode,
    200,
  )
  assert.equal(
    (await publisher.inject({ url: runtimePath, headers: viewerHeaders }))
      .statusCode,
    403,
  )
  assert.equal((await changeRuntime(viewerHeaders)).statusCode, 403)
  if (dir)
    await writeFile(
      join(dir, 'current-policy.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_PUBLISHER_BFF_CHROMIUM',
          checkedAt: new Date().toISOString(),
          upgrade,
          moneyUpgrade,
          runtimeUpgrade,
          legacySenderPreserved: true,
          initialDigest: bootstrap.digest,
          activatedDigest: data.configDigest,
          activeVersion: data.version,
          oldEventId: before.eventId,
          oldAcceptedAt: before.acceptedAt,
          oldDeadline: before.deadlineAt,
          duplicatePreserved: true,
          newEventId: admitted.eventId,
          newDeadlineMs: 91000,
          validatedBeforeActivation: 1,
          historyPreserved: true,
          flush: {
            rpc: 'FIXED_LOCAL_RESPONSES',
            operationId: acceptedFlush.operationId,
            result: blocked,
            ledger: money,
            lostResponseRecovered: true,
            machineBearerDenied: 403,
          },
          concurrentEditStatuses: [202, 409],
          preview: validated.validationReport,
          restoredLogicalSha256: restored.logicalSha256,
          lostActivationRecoveredAfterReload: true,
          staleActiveVersionStatus: stale.statusCode,
          immutableValidated: true,
          revokedSessionStatus: 401,
          deniedScopeStatus: 403,
          viewportWidth: 360,
        },
        null,
        2,
      ) + '\n',
    )
  await course.finish()
})
