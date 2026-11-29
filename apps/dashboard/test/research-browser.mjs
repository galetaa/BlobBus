import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'
import { chromium } from 'playwright-core'
import { researchCapabilities, researchPreflight, researchRunView, researchReport } from '@blobbus/config/benchmark-research'
import { dashboardServer, browserOrigin } from '../dist/server.js'
import { mountWeb } from '../dist/web.js'

async function checkCorruptResearchCommand(page, origin) {
  const prefix = '/bff/v1/research-benchmarks'
  const session = await (await page.request.get(origin + '/bff/v1/auth/session')).json()
  const catalog = researchCapabilities.parse(await (await page.request.get(origin + prefix + '/catalog')).json())
  const key = ['bb-research-command', session.userId, session.authRevision, catalog.catalog.catalogSha256, 'preflight'].join('/')
  const otherKey = ['bb-research-command', session.userId, session.authRevision, 'another-run', 'stop'].join('/')
  const corrupt = '{"key":'
  await page.evaluate(({ key, otherKey, corrupt }) => {
    globalThis.sessionStorage.setItem(key, corrupt)
    globalThis.sessionStorage.setItem(otherKey, 'unrelated-record')
  }, { key, otherKey, corrupt })
  const writes = []
  const observe = request => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith(prefix)) writes.push(request.url())
  }
  page.on('request', observe)
  await page.goto(origin + '/benchmarks/research')
  const recovery = page.getByTestId('command-recovery')
  await recovery.waitFor()
  const reason = page.getByLabel('Вопрос или причина исследования', { exact: true })
  assert.equal(await reason.isDisabled(), true, 'corrupt persisted command also blocks edits to a new request')
  const prepare = page.getByRole('button', { name: 'Проверить исследовательский прогон', exact: true })
  assert.equal(await prepare.isDisabled(), true, 'corrupt persisted command blocks a new submission')
  const reset = recovery.getByRole('button', { name: 'Сбросить повреждённую запись', exact: true })
  const cancelDialog = page.waitForEvent('dialog')
  const cancelClick = reset.click()
  const cancellation = await cancelDialog
  assert.equal(cancellation.type(), 'confirm')
  await cancellation.dismiss()
  await cancelClick
  assert.equal(await page.evaluate(key => globalThis.sessionStorage.getItem(key), key), corrupt)
  assert.equal(await prepare.isDisabled(), true)
  assert.equal(await recovery.isVisible(), true)
  const acceptDialog = page.waitForEvent('dialog')
  const acceptClick = reset.click()
  const confirmation = await acceptDialog
  assert.equal(confirmation.type(), 'confirm')
  await confirmation.accept()
  await acceptClick
  await page.getByText('Повреждённая запись удалена из этого браузера. Серверные операции не изменены.', { exact: true }).waitFor()
  assert.equal(await page.evaluate(key => globalThis.sessionStorage.getItem(key), key), null)
  assert.equal(await page.evaluate(key => globalThis.sessionStorage.getItem(key), otherKey), 'unrelated-record')
  assert.equal(await recovery.count(), 0)
  assert.equal(await reason.isEnabled(), true)
  await reason.fill('Проверка восстановления локальной записи без отправки команд')
  assert.equal(await prepare.isEnabled(), true)
  assert.deepEqual(writes, [], 'local recovery neither starts nor cancels a server operation')
  page.removeListener('request', observe)
  return { corruptBlocks: true, cancelPreserves: true, confirmRemovesOnlyCorrupt: true, newSubmissionEnabled: true, mutationRequests: writes.length }
}

// Real browser, sessions, BFF, PostgreSQL and detached replay worker. Only the
// workload's network is a declared model; no HTTP responses or result data are mocked.
export async function checkResearchBrowser({ t, auth, users, jobs, password, other }) {
  const reserve = createServer()
  reserve.listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = reserve.address().port
  await new Promise((resolve) => reserve.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const api = dashboardServer(auth, jobs, origin, users, true)
  await mountWeb(api, 'local-demo', 'Исследование метода BlobBus', true)
  await api.listen({ host: '127.0.0.1', port })
  t.after(() => api.close())
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH ? { executablePath: process.env.BB_CHROMIUM_PATH } : {}),
  })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, locale: 'ru-RU' })
  page.setDefaultTimeout(20000)
  const errors = []
  const observeErrors = (target) => {
    target.on('pageerror', (error) => errors.push(error.message))
    target.on('console', (message) => {
      if (message.type() === 'error' && /Content Security Policy/.test(message.text())) errors.push(message.text())
    })
  }
  observeErrors(page)
  const folder = process.env.BB_RESEARCH_BROWSER_EVIDENCE
  if (folder) await mkdir(folder, { recursive: true })
  async function login(target, user) {
    await target.goto(origin + '/benchmarks/research')
    await target.getByLabel('Логин', { exact: true }).fill(user)
    await target.getByLabel('Пароль', { exact: true }).fill(password)
    await target.getByRole('button', { name: 'Войти', exact: true }).click()
    await target.getByRole('heading', { name: 'Исследование метода', exact: true }).waitFor()
    await target.getByLabel('Изменяемый фактор', { exact: true }).waitFor()
  }
  const prefix = '/bff/v1/research-benchmarks'
  try {
    await login(page, 'research.owner')
    await page.getByLabel('Сценарий исследования', { exact: true }).selectOption('W1-01')
    await page.getByLabel('Изменяемый фактор', { exact: true }).selectOption('reference')
    await page.getByLabel('Политики для сравнения', { exact: true }).selectOption('blobbus_v1')
    await page.getByLabel('Вопрос или причина исследования', { exact: true }).fill('Проверка пути от интерфейса до воспроизводимого результата B7')
    const submitted = page.waitForResponse((response) => new URL(response.url()).pathname === prefix + '/preflights' && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Проверить исследовательский прогон', exact: true }).click()
    const preflightResponse = await submitted
    assert.equal(preflightResponse.status(), 202)
    const preflightRequest = preflightResponse.request().postDataJSON()
    const pending = researchPreflight.parse(await preflightResponse.json())
    assert.equal(pending.selection.profileId, 'W1-01')
    assert.equal(pending.selection.preset, 'blobbus_v1')
    assert.equal(pending.selection.seed, '1')
    assert.equal(pending.selection.experiment, 'reference')
    await page.getByText('Предложено запросов', { exact: true }).waitFor({ timeout: 60000 })
    const checked = await page.request.get(origin + prefix + '/preflights/' + pending.reviewId)
    assert.equal(checked.status(), 200)
    const review = researchPreflight.parse(await checked.json())
    assert.equal(review.status, 'READY')
    assert.equal(review.preview.source, 'SIMULATED_EXOGENOUS')
    assert.equal(review.preview.policies.length, 1)
    const accepted = page.waitForResponse((response) => new URL(response.url()).pathname === prefix + '/runs' && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Запустить исследование', exact: true }).click()
    const startResponse = await accepted
    assert.equal(startResponse.status(), 202)
    const started = researchRunView.parse(await startResponse.json())
    assert.equal(started.reviewId, review.reviewId)
    assert.equal(startResponse.request().postDataJSON().previewSha256, review.preview.previewSha256)
    await page.waitForURL(origin + '/benchmarks/research/' + started.runId)
    await page.getByText('Проверка журнала и повтор пройдены', { exact: true }).waitFor({ timeout: 90000 })
    await page.getByRole('heading', { name: 'Стоимость вместе с доставкой', exact: true }).waitFor()
    const runResponse = await page.request.get(origin + prefix + '/runs/' + started.runId)
    assert.equal(runResponse.status(), 200)
    const run = researchRunView.parse(await runResponse.json())
    assert.equal(run.lifecycle, 'COMPLETED')
    assert.equal(run.verification.status, 'VERIFIED')
    const reportResponse = await page.request.get(origin + prefix + '/runs/' + run.runId + '/report')
    assert.equal(reportResponse.status(), 200)
    const report = researchReport.parse(await reportResponse.json())
    assert.equal(report.resultSha256, run.resultSha256)
    assert.equal(report.source, 'SIMULATED_EXOGENOUS')
    assert.equal(report.result.results.length, 1)
    assert.equal(report.result.results[0].preset, 'blobbus_v1')
    const rows = page.locator('.research-table-scroll tbody tr')
    assert.equal(await rows.count(), 1)
    assert.equal((await rows.locator('td').first().innerText()).replace(/\s/g, ''), report.result.results[0].finalizedWei)
    await page.getByText('Модельные данные · Прогон завершён', { exact: true }).waitFor()
    if (folder) {
      await page.screenshot({ path: join(folder, 'research-result-desktop.png'), fullPage: true, animations: 'disabled' })
      await page.locator('.research-results').screenshot({ path: join(folder, 'research-evidence-desktop.png'), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), 'verified research result reflows at 360px')
    if (folder) await page.screenshot({ path: join(folder, 'research-result-mobile.png'), fullPage: true, animations: 'disabled' })
    const exportLink = page.getByRole('link', { name: 'Скачать проверенный результат JSON', exact: true })
    const pinnedPath = await exportLink.getAttribute('href')
    assert.equal(new URL(pinnedPath, origin).searchParams.get('sha256'), run.resultSha256)
    const downloadedFile = page.waitForEvent('download')
    await exportLink.click()
    const download = await downloadedFile
    assert.equal(download.url(), origin + pinnedPath)
    assert.equal(await download.failure(), null)
    assert.equal(download.suggestedFilename(), 'research-' + run.runId + '.json')
    const bytes = await readFile(await download.path())
    assert.equal(researchReport.parse(JSON.parse(bytes.toString())).resultSha256, run.resultSha256)
    const fileSha256 = createHash('sha256').update(bytes).digest('hex')
    // Chromium download navigation does not emit a page response consistently.
    // Verify the actual clicked download and the same immutable, pinned HTTP export.
    const exportResponse = await page.request.get(origin + pinnedPath)
    assert.equal(exportResponse.status(), 200)
    assert.deepEqual(await exportResponse.body(), bytes)
    assert.equal(exportResponse.headers()['content-digest'], 'sha-256=:' + createHash('sha256').update(bytes).digest('base64') + ':')
    const wrongPin = await page.request.get(origin + prefix + '/runs/' + run.runId + '/report/download?sha256=' + '0'.repeat(64))
    assert.equal(wrongPin.status(), 409)
    const outside = await page.request.get(origin + prefix + '/runs/' + run.runId, {
      headers: { cookie: browserOrigin(origin, true).cookie + '=' + other.token },
    })
    assert.equal(outside.status(), 404, 'another researcher cannot read the owner result')
    const outsideExport = await page.request.get(origin + pinnedPath, {
      headers: { cookie: browserOrigin(origin, true).cookie + '=' + other.token },
    })
    assert.equal(outsideExport.status(), 404, 'pinned export keeps the same actor scope')
    const commandRecovery = await checkCorruptResearchCommand(page, origin)
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.goto(origin + '/method')
    await page.getByRole('heading', { name: /Стоимость и сроки\./ }).waitFor()
    await page.getByText('BFF доступен', { exact: true }).waitFor()
    if (folder) await page.screenshot({ path: join(folder, 'method-svg-desktop.png'), animations: 'disabled' })
    const viewer = await browser.newPage({ viewport: { width: 360, height: 800 }, locale: 'ru-RU' })
    observeErrors(viewer)
    await login(viewer, 'research.viewer')
    assert.equal(await viewer.getByRole('button', { name: 'Проверить исследовательский прогон', exact: true }).isDisabled(), true)
    const viewerSession = await (await viewer.request.get(origin + '/bff/v1/auth/session')).json()
    const denied = await viewer.request.post(origin + prefix + '/preflights', {
      headers: { origin, 'x-csrf-token': viewerSession.csrfToken, 'idempotency-key': randomUUID() },
      data: preflightRequest,
    })
    assert.equal(denied.status(), 403)
    assert.equal((await denied.json()).error.code, 'SCOPE_DENIED')
    assert.deepEqual(errors, [], 'research navigation, execution, report and export have no page errors or CSP errors')
    if (folder) {
      await writeFile(join(folder, 'research-report.json'), bytes)
      await writeFile(join(folder, 'research-browser-evidence.json'), JSON.stringify({
        source: 'REAL_CHROMIUM_BFF_POSTGRES_DETACHED_REPLAY', dataSource: 'SIMULATED_EXOGENOUS',
        capturedAt: new Date().toISOString(), browser: browser.version(),
        selection: run.selection, reviewId: review.reviewId, previewSha256: review.preview.previewSha256,
        runId: run.runId, lifecycle: run.lifecycle, verification: run.verification,
        resultSha256: run.resultSha256, exportSha256: fileSha256,
        wrongPinStatus: wrongPin.status(), otherReadStatus: outside.status(), otherExportStatus: outsideExport.status(),
        viewerMutationStatus: denied.status(), commandRecovery, pageErrors: errors,
      }, null, 2) + '\n')
    }
  } catch (error) {
    if (folder) await page.screenshot({ path: join(folder, 'research-browser-failure.png'), fullPage: true, animations: 'disabled' })
    throw error
  }
}
