import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import process from 'node:process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { URL } from 'node:url'
export async function editProfileInTwoSessions(
  t,
  { origin, password, workspace, eventId, withRuntimeOutage },
) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH
      ? { executablePath: process.env.BB_CHROMIUM_PATH }
      : {}),
  })
  t.after(() => browser.close())
  const folder = process.env.BB_TEST_CLOUD_SCREENSHOTS
  if (folder) {
    assert.ok(
      withRuntimeOutage,
      'Screenshot evidence requires the TLS qualification',
    )
    await mkdir(folder, { recursive: true })
  }
  const captures = []
  async function capture(id, page, anchor, metadata) {
    if (!folder) return
    await anchor.evaluate((element) =>
      element.scrollIntoView({ block: 'center' }),
    )
    const image = await page.screenshot({
      animations: 'disabled',
      path: join(folder, id + '.png'),
    })
    captures.push({
      id,
      file: id + '.png',
      capturedAt: new Date().toISOString(),
      session: page === desktop ? 'desktop' : 'mobile',
      viewport: page.viewportSize(),
      sha256: createHash('sha256').update(image).digest('hex'),
      ...metadata,
    })
  }
  const onResponse = (page, url, method) =>
    page.waitForResponse(
      (response) =>
        response.url().split('?')[0] === url &&
        response.request().method() === method,
    )
  async function open(width, height) {
    const context = await browser.newContext({
      viewport: { width, height },
      locale: 'ru',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    await page.goto(origin + '/profile')
    await page.getByLabel('Логин', { exact: true }).fill('viewer.ws')
    await page.getByLabel('Пароль', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
    await page.getByLabel('Имя в рабочем пространстве').waitFor()
    return page
  }
  const [desktop, mobile] = await Promise.all([open(1366, 768), open(390, 844)])
  const field = (p) => p.getByLabel('Имя в рабочем пространстве')
  await capture('SC-027', desktop, field(desktop), {
    resource: 'profile',
    revision: '2',
  })
  await field(mobile).fill('С телефона')
  await field(desktop).fill('С компьютера')
  const url = origin + '/bff/v1/workspaces/' + workspace + '/profile'
  const requestIds = []
  await desktop.route(url, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue()
    requestIds.push(route.request().headers()['idempotency-key'])
    if (requestIds.length === 1) {
      const accepted = await route.fetch()
      assert.equal(accepted.status(), 200)
      return route.abort('connectionreset')
    }
    return route.continue()
  })
  await desktop.getByRole('button', { name: 'Сохранить профиль' }).click()
  await desktop.getByRole('button', { name: 'Повторить сохранение' }).click()
  await desktop.getByText(/Сохранена версия 3\./).waitFor()
  assert.equal(requestIds.length, 2)
  assert.equal(requestIds[0], requestIds[1])
  const rejected = onResponse(mobile, url, 'PATCH')
  await mobile.getByRole('button', { name: 'Сохранить профиль' }).click()
  assert.equal((await rejected).status(), 409)
  await mobile
    .getByRole('alert')
    .filter({ hasText: 'Другой пользователь' })
    .waitFor()
  await mobile.getByRole('button', { name: 'Перечитать профиль' }).click()
  const compare = mobile.getByRole('button', { name: /Сравнил, применить/ })
  await compare.waitFor()
  assert.equal(await field(mobile).inputValue(), 'С телефона')
  await capture('SC-030', mobile, compare, {
    resource: 'profile',
    attemptedRevision: '2',
    currentRevision: '3',
    httpStatus: 409,
  })
  await compare.click()
  await mobile.getByRole('button', { name: 'Сохранить профиль' }).click()
  await mobile.getByText(/Сохранена версия 4\./).waitFor()
  await desktop.getByRole('button', { name: 'Перечитать профиль' }).click()
  await desktop.waitForFunction(
    () =>
      globalThis.document.querySelector('input[maxlength="120"]')?.value ===
      'С телефона',
  )
  await mobile.reload()
  assert.equal(await field(mobile).inputValue(), 'С телефона')
  if (withRuntimeOutage) {
    const draft = 'Ввод во время недоступности'
    await field(desktop).fill(draft)
    await withRuntimeOutage(async () => {
      const failed = onResponse(desktop, url, 'PATCH')
      await desktop.getByRole('button', { name: 'Сохранить профиль' }).click()
      const response = await failed
      assert.equal(response.status(), 503)
      assert.equal((await response.json()).error.code, 'CLOUD_UNAVAILABLE')
      const failedRequestId = (await response.json()).error.requestId
      const retry = desktop.getByRole('button', {
        name: 'Повторить сохранение',
      })
      await retry.waitFor()
      const refresh = await onResponse(desktop, url, 'GET')
      assert.equal(refresh.status(), 503)
      assert.equal(await field(desktop).inputValue(), draft)
      await desktop.getByText(/^Данные устарели\. Последняя успешная синхронизация:/).first().waitFor()
      const diagnostic = desktop.getByRole('alert').filter({ hasText: failedRequestId })
      await diagnostic.getByText('Безопасная диагностика', { exact: true }).click()
      const support = JSON.parse(await diagnostic.locator('pre.support-bundle').textContent())
      assert.equal(support.requestId, failedRequestId)
      assert.equal(support.code, 'CLOUD_UNAVAILABLE')
      assert.equal(support.method, 'PATCH')
      assert(!JSON.stringify(support).includes(draft), 'profile text must not enter support diagnostics')
      assert.equal(await desktop.getByText(/^Сохранена версия/).count(), 0)
      assert.equal(
        await desktop
          .getByText(
            'Связь с облачной базой прервана. Сохранение не подтверждено.',
            { exact: true },
          )
          .count(),
        1,
      )
      const session = await desktop.request.get(origin + '/bff/v1/auth/session')
      assert.equal(session.status(), 200)
      await capture('SC-031', desktop, retry, {
        resource: 'profile',
        confirmedRevision: '4',
        httpStatus: 503,
        localSessionStatus: 200,
      })
      return response.request().headers()['idempotency-key']
    })
    const restored = onResponse(desktop, url, 'PATCH')
    await desktop.getByRole('button', { name: 'Повторить сохранение' }).click()
    const response = await restored
    assert.equal(response.status(), 200)
    assert.equal((await response.json()).revision, '5')
    assert.equal(requestIds.length, 4)
    assert.equal(requestIds[2], requestIds[3])
    await desktop.getByText('Сохранена версия 5.', { exact: true }).waitFor()
    await mobile.reload()
    assert.equal(await field(mobile).inputValue(), draft)
  }
  await desktop.unroute(url)
  // The BFF can commit successfully before a gateway replaces its response
  // with JSON 5xx. Keep the same immutable command and resolve its receipt.
  for (const status of [500, 502, 504]) {
    const before = await (await desktop.request.get(url)).json()
    const draft = 'Подтверждение после HTTP ' + status
    const attempts = []
    let committed
    const gatewayFailure = async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue()
      attempts.push({
        key: route.request().headers()['idempotency-key'],
        body: route.request().postDataJSON(),
      })
      if (attempts.length === 1) {
        const accepted = await route.fetch()
        assert.equal(accepted.status(), 200)
        committed = await accepted.json()
        return route.fulfill({
          status,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } },
        })
      }
      return route.continue()
    }
    await desktop.route(url, gatewayFailure)
    await field(desktop).fill(draft)
    const failed = onResponse(desktop, url, 'PATCH')
    await desktop.getByRole('button', { name: 'Сохранить профиль' }).click()
    assert.equal((await failed).status(), status)
    const retry = desktop.getByRole('button', { name: 'Повторить сохранение' })
    await retry.waitFor()
    assert.equal(await field(desktop).isDisabled(), true)
    assert.equal(await field(desktop).inputValue(), draft)
    assert.equal(await desktop.getByText('Сохранена версия ' + committed.revision + '.', { exact: true }).count(), 0)
    const stored = await (await desktop.request.get(url)).json()
    assert.equal(stored.displayName, draft)
    assert.equal(BigInt(stored.revision), BigInt(before.revision) + 1n)
    const resolved = onResponse(desktop, url, 'PATCH')
    await retry.click()
    const response = await resolved
    assert.equal(response.status(), 200)
    const { requestId: firstRequestId, ...committedReceipt } = committed
    const { requestId: replayRequestId, ...replayedReceipt } = await response.json()
    assert.deepEqual(replayedReceipt, committedReceipt)
    assert.notEqual(replayRequestId, firstRequestId)
    await desktop.getByText('Сохранена версия ' + stored.revision + '.', { exact: true }).waitFor()
    assert.equal(await field(desktop).isDisabled(), false)
    assert.equal(attempts.length, 2)
    assert.ok(attempts[0].key)
    assert.deepEqual(attempts[1], attempts[0])
    const after = await (await desktop.request.get(url)).json()
    assert.equal(after.revision, stored.revision)
    assert.equal(after.displayName, draft)
    await desktop.waitForFunction(
      (value) => globalThis.document.querySelector('input[maxlength="120"]')?.value === value,
      draft,
    )
    await desktop.unroute(url, gatewayFailure)
  }
  await desktop
    .getByRole('link', { name: 'Общие данные', exact: true })
    .click()
  await desktop.getByRole('button', { name: 'Создать представление' }).click()
  await desktop.getByLabel('Название представления').fill('Общий срез GPU')
  await desktop.getByLabel('Видимость').selectOption('WORKSPACE')
  const filters = desktop.getByLabel('Фильтры в формате JSON', { exact: true })
  const savedContext = JSON.parse(await filters.inputValue())
  await filters.fill(JSON.stringify({ ...savedContext, serviceClass: 2, sequenceFrom: '10' }))
  const viewsUrl = origin + '/bff/v1/workspaces/' + workspace + '/views'
  const committed = onResponse(desktop, viewsUrl, 'POST')
  await desktop.getByRole('button', { name: 'Сохранить запись' }).click()
  await desktop.getByRole('heading', { name: 'Общий срез GPU' }).waitFor()
  const saved = await committed
  assert.equal(saved.status(), 201)
  const { resourceId, revision, operationId } = await saved.json()
  assert.equal(revision, '1')
  await capture(
    'SC-028',
    desktop,
    desktop.getByRole('heading', { name: 'Общий срез GPU' }),
    {
      resource: 'sharedView',
      resourceId,
      revision,
      operationId,
      httpStatus: 201,
    },
  )
  const read = onResponse(mobile, viewsUrl, 'GET')
  await mobile.goto(origin + '/workspaces')
  await mobile.getByRole('heading', { name: 'Общий срез GPU' }).waitFor()
  const shared = (await (await read).json()).items.find(
    (item) => item.id === resourceId,
  )
  assert.equal(shared.revision, revision)
  assert.equal(shared.name, 'Общий срез GPU')
  assert.equal(shared.filters.appId, savedContext.appId)
  assert.equal(shared.filters.serviceClass, 2)
  const applyView = desktop.locator('article').filter({ hasText: 'Общий срез GPU' })
    .getByRole('link', { name: 'Применить представление', exact: true })
  const target = new URL(await applyView.getAttribute('href'), origin)
  assert.equal(target.pathname, '/events')
  assert.deepEqual(Object.fromEntries(target.searchParams), { serviceClass: '2', sequenceFrom: '10' })
  await capture(
    'SC-029',
    mobile,
    mobile.locator('article').filter({ hasText: 'Общий срез GPU' }),
    { resource: 'sharedView', resourceId, revision },
  )
  await applyView.click()
  await desktop.waitForURL((url) => url.pathname === '/events')
  await desktop.getByRole('heading', { name: 'События и восстановление', exact: true }).waitFor()
  assert.equal(await desktop.getByText('Проверьте фильтры в адресе страницы.', { exact: true }).count(), 0)
  await desktop.getByText(/^Фильтры событий/).click()
  assert.equal(await desktop.getByLabel('Класс обслуживания', { exact: true }).inputValue(), '2')
  assert.equal(await desktop.getByLabel('С позиции', { exact: true }).inputValue(), '10')
  await desktop.goto(origin + '/workspaces/' + eventId)
  await desktop.getByRole('button', { name: 'Добавить заметку' }).click()
  assert.equal(
    await desktop.getByLabel('Event ID заметки').inputValue(),
    eventId,
  )
  await desktop
    .getByLabel('Текст заметки', { exact: true })
    .fill('Проверено второй сменой')
  await desktop.getByRole('button', { name: 'Сохранить запись' }).click()
  await desktop.getByText('Проверено второй сменой', { exact: true }).waitFor()
  await mobile
    .getByRole('button', { name: 'Заметки событий', exact: true })
    .click()
  let article = mobile
    .locator('article')
    .filter({ hasText: 'Проверено второй сменой' })
  assert.equal(
    await article
      .getByRole('link', { name: 'Открыть событие в reader' })
      .getAttribute('href'),
    '/events/' + eventId,
  )
  await capture('SC-043', mobile, article, {
    resource: 'eventNote',
    eventId,
    revision: '1',
  })
  await article.getByRole('button', { name: 'Открыть для изменения' }).click()
  await mobile
    .getByLabel('Текст заметки', { exact: true })
    .fill('Дополнено после проверки')
  await mobile.getByRole('button', { name: 'Сохранить запись' }).click()
  await mobile.getByText('Дополнено после проверки', { exact: true }).waitFor()
  await desktop.getByRole('button', { name: 'Обновить список' }).click()
  article = desktop
    .locator('article')
    .filter({ hasText: 'Дополнено после проверки' })
  await article.getByRole('button', { name: 'Открыть для изменения' }).click()
  await desktop.getByRole('button', { name: 'Удалить…', exact: true }).click()
  await desktop.getByLabel('Причина изменения').fill('Проверка завершена')
  await desktop
    .getByRole('button', { name: 'Удалить запись', exact: true })
    .click()
  await desktop.getByText('Удаление подтверждено.', { exact: true }).waitFor()
  await mobile.reload()
  await mobile
    .getByRole('button', { name: 'Заметки событий', exact: true })
    .click()
  await mobile.getByText('Заметок пока нет.', { exact: true }).waitFor()
  if (folder) {
    assert.equal(captures.length, 6)
    await writeFile(
      join(folder, 'manifest.json'),
      JSON.stringify(
        {
          profile: 'LOCAL_TLS_POSTGRESQL_CHROMIUM',
          workspace,
          browser: browser.version(),
          runtimeRole: 'test_ws_runtime',
          provisionRole: 'test_ws_member',
          origin: 'HTTP loopback',
          sessions: 'Two isolated Chromium contexts on one computer',
          readerMetadata: 'Synthetic fixed response for event-note lookup',
          savedEventView: { applied: true, applicationContextChecked: true, applicationIdExcludedFromReaderQuery: true, serviceClass: '2', sequenceFrom: '10' },
          captures,
        },
        null,
        2,
      ) + '\n',
    )
  }
}
