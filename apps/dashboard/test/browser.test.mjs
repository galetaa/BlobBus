import { courseCaptures } from './course-captures.mjs'
import { methodBrowserChecks } from './method-browser-checks.mjs'
import { draftProcess } from './producer-process.mjs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { URL, fileURLToPath } from 'node:url'
import { sha256Hex } from '@blobbus/config'
import { readerEvent } from '@blobbus/config/reader-view'
import { consumerReceipt } from '@blobbus/config/publication'
import { readApplication } from '@blobbus/config/files'
import process from 'node:process'
import pg from 'pg'
import { chromium } from 'playwright-core'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { migrateProducer } from '../../demo-producer/dist/index.js'
import { actor } from '../../demo-producer/test/draft-support.mjs'
import { manifest as fixedManifest } from '../../demo-producer/test/support.mjs'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { dashboardServer } from '../dist/server.js'
import { mountWeb } from '../dist/web.js'

test(
  'Production Next.js interface on desktop and mobile creates an account, authenticates, edits, reads, deletes and publishes SQLite drafts',
  { timeout: 120000 },
  async (t) => {
    process.env.BB_BENCHMARK_RUN_DIR = join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'research-runs')
    const owner = new pg.Pool({ user: 'bb_test_migrator' }),
      control = new pg.Pool({ user: 'bb_test_control' })
    t.after(() => Promise.all([owner.end(), control.end()]))
    await migrateStore(owner, 'control')
    const dir = process.env.BB_UI_EVIDENCE_DIR
    if (dir) await mkdir(dir, { recursive: true })
    const net =
      process.env.BB_QUALIFY_SCENARIO === 'JOB'
        ? process.env.BB_DEVNET_DIR
        : null
    let manifest = fixedManifest
    if (net) {
      const deployment = JSON.parse(
        await readFile(join(net, 'manifest.json'), 'utf8'),
      )
      const fixed = JSON.parse(
        await readFile(
          new URL('../../../fixtures/gpu-v1/application.json', import.meta.url),
          'utf8',
        ),
      )
      const bytes =
        JSON.stringify(
          {
            ...fixed,
            registry: deployment.registryAddress.toLowerCase(),
            chainId: deployment.chainId,
          },
          null,
          2,
        ) + '\n'
      const path = join(net, 'dispatch-app.json')
      await writeFile(path, bytes, { mode: 0o600 })
      manifest = readApplication(
        path,
        sha256Hex(Buffer.from(bytes)),
        fileURLToPath(
          new URL('../../../packages/config/schemas/', import.meta.url),
        ),
      )
    }
    const passwords = await Passwords.create(),
      auth = new DashboardAuth(control, passwords, randomBytes(32), manifest),
      users = new OwnerUsers(auth, randomBytes(32))
    const ownerPass = randomBytes(20).toString('hex'),
      memberPass = randomBytes(20).toString('hex')
    await auth.bootstrap(
      {
        login: 'studio.owner',
        displayName: 'Владелец установки',
        scopes: [
          ...actor.scopes,
          'events:read', 'deliveries:read',
          'events:publish',
          'benchmarks:read',
          'benchmarks:import',
        ],
        appIds: actor.appIds,
        jobGrants: actor.jobGrants,
      },
      ownerPass,
    )
    const file = net
      ? join(net, 'dispatch-producer.sqlite')
      : join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'browser.sqlite')
    migrateProducer(file)
    const db = new DatabaseSync(file, { readOnly: true })
    t.after(() => db.close())
    const service = await draftProcess(t, {
      file,
      manifestPath: net
        ? join(net, 'dispatch-app.json')
        : fileURLToPath(
            new URL(
              '../../../fixtures/gpu-v1/application.json',
              import.meta.url,
            ),
          ),
      digest: manifest.digest,
      scopes: actor.scopes,
    })
    const reserve = createServer()
    reserve.listen(0, '127.0.0.1')
    await once(reserve, 'listening')
    const port = reserve.address().port
    await new Promise((done) => reserve.close(done))
    const base = 'http://127.0.0.1:' + port
    const server = dashboardServer(
      auth,
      new JobDraftClient(service.origin, service.key),
      base,
      users,
      true,
    )
    await mountWeb(server, 'local-demo', 'Учебная установка', true)
    await server.listen({ host: '127.0.0.1', port })
    t.after(() => server.close())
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
    page.setDefaultTimeout(8000)
    const errs = []
    page.on('pageerror', (e) => errs.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && m.text().includes('Content Security Policy'))
        errs.push(m.text())
    })
    const shot = async (name) => {
      if (dir)
        await page.screenshot({
          path: join(dir, name + '.png'),
          fullPage: true,
        })
    }
    const course = courseCaptures('jobs', browser, manifest)
    const button = (name) => page.getByRole('button', { name, exact: true })
    const link = (name) => page.getByRole('link', { name, exact: true })
    async function login(who, pass) {
      await page.getByLabel('Логин', { exact: true }).fill(who)
      await page.getByLabel('Пароль', { exact: true }).fill(pass)
      await button('Войти').click()
    }
    await page.goto(base + '/jobs')
    assert.equal(await page.getByText('HTTP без шифрования', { exact: false }).count(), 0)
    await button('Войти').waitFor()
    await shot('sc-001-login')
    await login('studio.owner', ownerPass)
    const listRoute = '**/bff/v1/benchmark-runs'
    await page.route(listRoute, (route) => route.abort('failed'), { times: 1 })
    await link('Исследования').click()
    await button('Обновить список').click()
    await page
      .getByText('Сохранённых прогонов пока нет. Подготовьте первый эксперимент выше.')
      .waitFor()
    await page.getByText('Подготовить прогон', { exact: true }).click()
    await course.step(
      'SC-032',
      'owner',
      button('Проверить параметры'),
      'Параметры воспроизводимой симуляции перед проверкой.',
    )
    const checks = []
    const capture = async (id, name) => {
      if (!dir) return
      const response = await page.request.get(
        base + '/v1/control/benchmark-reviews/' + id,
      )
      assert.equal(response.status(), 200)
      await writeFile(join(dir, name + '.json'), await response.body())
    }
    await page.route(listRoute, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch(),
        body = await response.json()
      checks.push([
        route.request().headers()['idempotency-key'],
        body.operationId,
      ])
      if (checks.length === 1) await route.abort('failed')
      else await route.fulfill({ response })
    })
    await button('Проверить параметры').click()
    await button('Повторить запрос проверки').waitFor()
    await page.reload()
    await page.getByText('Подготовить прогон', { exact: true }).click()
    await button('Повторить запрос проверки').click()
    await page.getByRole('heading', { name: 'Проверка пройдена' }).waitFor()
    assert.ok(checks[0][1])
    assert.deepEqual(checks[0], checks[1])
    const outcome = page.getByRole('region', { name: 'Результат проверки' })
    assert.match(await outcome.innerText(), /193.*17.*176/)
    await course.step(
      'SC-033',
      'owner',
      outcome,
      'Проверка параметров завершилась. Видны профиль и размер входной нагрузки.',
      { operationId: checks[1][1] },
    )
    await capture(checks[1][1], 'preflight-allowed')
    if (dir)
      await outcome.screenshot({ path: join(dir, 'preflight-allowed.png') })
    await page.getByLabel('Лимит бюджета, wei').fill('0')
    await page
      .getByText('Параметры изменились. Выполните проверку ещё раз.')
      .waitFor()
    assert.equal(await outcome.count(), 0)
    await button('Проверить параметры').click()
    await page
      .getByRole('heading', { name: 'Запуск с этими параметрами невозможен' })
      .waitFor()
    assert.match(await outcome.innerText(), /Недостаточно бюджета/)
    assert.equal(await button('Запустить симуляцию').isDisabled(), true)
    await capture(checks[2][1], 'preflight-budget')
    if (dir)
      await outcome.screenshot({ path: join(dir, 'preflight-budget.png') })
    await page.unroute(listRoute)
    await page.getByText('Подготовить прогон', { exact: true }).click()
    const importRoute = '**/bff/v1/benchmark-runs/reference-imports'
    const importAttempts = []
    await page.route(importRoute, async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      importAttempts.push([
        route.request().headers()['idempotency-key'],
        body.operationId,
      ])
      if (importAttempts.length === 1) await route.abort('failed')
      else await route.fulfill({ response })
    })
    await button('Импортировать контрольную серию').click()
    await button('Повторить импорт').click()
    await page.getByText('Отчётов в контрольной серии: 7').waitFor()
    assert.equal(importAttempts.length, 2)
    assert.ok(importAttempts[0][1])
    assert.deepEqual(importAttempts[0], importAttempts[1])
    await page.unroute(importRoute)
    await link('W1-01 · seed 1').click()
    await page.getByRole('heading', { name: 'Сравнение политик' }).waitFor()
    assert.equal(await page.locator('.bench-table tbody tr').count(), 8)
    await methodBrowserChecks({ page, base, dir })
    assert.match(
      await page.locator('.bench-table tbody tr').last().innerText(),
      /160.*176/s,
    )
    const stage = page.getByLabel('Измеряемый этап')
    await stage.selectOption('inclusionToFinality')
    await page
      .getByText('Измерений: 160. Предложено в интервале: 176.')
      .waitFor()
    const p99 = page
      .getByText('p99, мс', { exact: true })
      .locator('..')
      .locator('dd')
    assert.equal((await p99.innerText()).replace(/\s/g, ''), '768000')
    await page.getByText(/Оценка p99 нестабильна/).waitFor()
    await page
      .getByText('Ожидает финальности транзакций', { exact: true })
      .first()
      .waitFor()
    if (dir) {
      const runId = page.url().split('/').at(-1)
      const imported = await (
        await page.request.get(
          base + '/v1/control/benchmark-runs/' + runId + '/analysis',
        )
      ).json()
      await writeFile(
        join(dir, 'reference-analysis.json'),
        JSON.stringify(imported) + '\n',
      )
    }
    await course.step(
      'SC-035',
      'owner',
      p99,
      'Распределение времени до финальности с числом измерений и предупреждением для p99.',
      { benchmarkRunId: page.url().split('/').at(-1) },
    )
    const publication = page.getByRole('region', {
      name: 'Публикации и производители',
    })
    await publication
      .getByLabel('Стадия публикации')
      .selectOption('rpcAccepted')
    await publication.getByText(/blob — 83, calldata/).waitFor()
    await publication.getByLabel('Стадия публикации').selectOption('finalized')
    await publication.getByText(/blob — 75, calldata/).waitFor()
    await publication.getByText('Режим выбора и подписанный класс').click()
    await publication
      .getByText('Разбиение недоступно', { exact: true })
      .first()
      .waitFor()
    await publication.getByText('Режим выбора и подписанный класс').click()
    const physical = publication
      .getByText('Payload в физическом объёме', { exact: true })
      .locator('..')
      .locator('dd')
    await physical.waitFor()
    const amount = page.locator('.bench-values dd').first()
    const initial = await amount.innerText()
    await page
      .getByLabel('Политика', { exact: true })
      .selectOption('calldata_immediate_v1')
    await publication
      .getByText('На выбранной стадии нет blob-пакетов.')
      .waitFor()
    assert.notEqual(await amount.innerText(), initial)
    await page.getByLabel('Интервал наблюдения').selectOption('warmup')
    assert.match(
      await page.locator('.bench-table tbody tr').last().innerText(),
      /17/,
    )
    await page.getByLabel('Интервал наблюдения').selectOption('steady')
    await course.step(
      'SC-036',
      'owner',
      page.locator('.bench-table'),
      'Сравнение восьми политик на одной нагрузке и временном интервале.',
      { benchmarkRunId: page.url().split('/').at(-1) },
    )
    await shot('benchmark-desktop')
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
      'benchmark reflows at 360px',
    )
    await shot('benchmark-mobile')
    const exportRoute = '**/bff/v1/benchmark-runs/*/exports'
    const exportAttempts = []
    await page.route(exportRoute, async (route) => {
      const response = await route.fetch()
      exportAttempts.push([
        route.request().headers()['idempotency-key'],
        (await response.json()).operationId,
      ])
      if (exportAttempts.length === 1) await route.abort('failed')
      else await route.fulfill({ response })
    })
    await page.getByLabel('Причина экспорта').fill('Повторить исследование')
    await button('Собрать ZIP').click()
    await button('Повторить запрос архива').waitFor()
    await page.reload()
    await button('Повторить запрос архива').click()
    const bundle = page.getByRole('link', {
      name: /Скачать исследовательский ZIP/,
    })
    await bundle.waitFor()
    await course.step(
      'SC-037',
      'owner',
      bundle,
      'Готовый исследовательский архив и сведения о его происхождении.',
      { operationId: exportAttempts[0][1] },
    )
    await page.waitForFunction(
      () =>
        !globalThis.sessionStorage.length ||
        !Object.keys(globalThis.sessionStorage).some((k) =>
          k.startsWith('bb-export/'),
        ),
    )
    assert.deepEqual(exportAttempts[0], exportAttempts[1])
    if (dir)
      await page
        .getByRole('heading', { name: 'Происхождение и отчёт' })
        .locator('..')
        .screenshot({ path: join(dir, 'research-zip-mobile.png') })
    const saved = page.waitForEvent('download')
    await bundle.click()
    const archive = await saved
    assert.match(archive.suggestedFilename(), /^benchmark-.*\.zip$/)
    assert.equal(
      sha256Hex(await readFile(await archive.path())).replace(/^0x/, ''),
      '515cc9e9d48b9f3f798fcdda14fcf3a430b9b92f8514f8f04d036c4cea6d6a3f',
    )
    const dl = page.waitForEvent('download')
    await page.getByRole('link', { name: /Скачать агрегаты JSON/ }).click()
    const download = await dl
    assert.match(download.suggestedFilename(), /^benchmark-.*\.json$/)
    assert.equal(await download.failure(), null)
    if (dir) await download.saveAs(join(dir, 'benchmark-summary.json'))
    await page.setViewportSize({ width: 1366, height: 768 })
    await link('Все прогоны').click()
    await page.getByText('Подготовить прогон', { exact: true }).click()
    await page.getByLabel('Профиль нагрузки').selectOption('W1-1')
    await page
      .getByLabel('Лимит бюджета, wei')
      .fill('1000000000000000000000000')
    await button('Проверить параметры').click()
    await page
      .getByRole('heading', { name: 'Проверка пройдена' })
      .waitFor({ timeout: 60000 })
    const starts = []
    await page.route(listRoute, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch(),
        v = await response.json()
      starts.push([
        route.request().headers()['idempotency-key'],
        v.operationId,
        v.runId,
      ])
      if (starts.length === 1) await route.abort('failed')
      else await route.fulfill({ response })
    })
    await button('Запустить симуляцию').click()
    await button('Повторить запрос · Запустить симуляцию').waitFor()
    await page.reload()
    await page.getByText('Подготовить прогон', { exact: true }).click()
    await button('Повторить запрос · Запустить симуляцию').click()
    await button('Остановить прогон').waitFor()
    assert.deepEqual(starts[0], starts[1])
    assert.equal(page.url().split('/').at(-1), starts[0][2])
    await page.unroute(listRoute)
    const progress = page.getByText(/^Создано событий [1-9]/)
    await progress.waitFor({ timeout: 60000 })
    await course.step(
      'SC-034',
      'owner',
      progress,
      'Счётчики запущенной симуляции до команды остановки.',
      { benchmarkRunId: starts[0][2] },
    )
    await button('Остановить прогон').click()
    await page
      .getByRole('heading', { name: 'Локальная симуляция · Остановлен' })
      .waitFor({ timeout: 60000 })
    await page.reload()
    await page.getByRole('heading', { name: 'Результат симуляции' }).waitFor()
    const run = await (
      await page.request.get(
        base + '/v1/control/benchmark-runs/' + starts[0][2],
      )
    ).json()
    assert.equal(run.run.lifecycle, 'STOPPED')
    assert.ok(run.outcome.stop.offered > 0)
    assert.ok(run.outcome.stop.offered < run.review.workload.offered)
    const measured = await (
      await page.request.get(
        base + '/v1/control/benchmark-runs/' + run.run.runId + '/analysis',
      )
    ).json()
    assert.equal(measured.resultSha256, run.outcome.resultSha256)
    const b7 = measured.policies.find((p) => p.preset === 'blobbus_v1')
    await page.getByLabel('Измеряемый этап').selectOption('outboxToApplication')
    const target =
      b7.publication.producers.find((p) => p.drrBytes > 0) ??
      b7.publication.producers[0]
    await publication
      .getByLabel('Производитель нагрузки')
      .selectOption(target.producer)
    const selectedBytes = publication
      .getByText('Выбрано планировщиком, байт записей', { exact: true })
      .locator('..')
      .locator('dd')
    assert.equal(
      (await selectedBytes.innerText()).replace(/\s/g, ''),
      String(target.selectedBytes),
    )
    const blob = b7.publication.finalized.BLOB
    if (blob.batches) {
      await publication
        .getByText('Из чего состоит физический объём blob')
        .click()
      const b = publication
        .getByText('Заполнение логического кадра нулями, байт', { exact: true })
        .locator('..')
        .locator('dd')
      assert.equal(
        (await b.innerText()).replace(/\s/g, ''),
        String(
          b7.publication.layout.abiCapacity * blob.batches - blob.encodedBytes,
        ),
      )
    }
    await publication.getByText('Режим выбора и подписанный класс').click()
    const latency = b7.steady.conditionalLatencyMs.outboxToApplication
    await page
      .getByText(
        'Измерений: ' +
          latency.count.toLocaleString('ru-RU') +
          '. Предложено в интервале: ' +
          b7.steady.offered.toLocaleString('ru-RU') +
          '.',
      )
      .waitFor()
    if (!latency.count)
      await page
        .getByText('Нет наблюдений с обеими отметками времени.')
        .waitFor()
    const ratio = page
      .getByText('Wei на байт payload', { exact: true })
      .locator('..')
      .locator('dd')
    const denom =
      b7.warmup.uniqueFinalizedPayloadBytes +
      b7.steady.uniqueFinalizedPayloadBytes
    assert.equal(
      await ratio.getAttribute('title'),
      b7.finalizedWei + ' / ' + denom,
    )
    if (b7.financialStatus === 'SETTLED' && denom) {
      const rounded =
        (BigInt(b7.finalizedWei) * 1000n + BigInt(Math.floor(denom / 2))) /
        BigInt(denom)
      const displayed = (await ratio.innerText()).replace(/\s/g, '').split(',')
      assert.equal(
        BigInt(displayed[0]) * 1000n +
          BigInt((displayed[1] ?? '').padEnd(3, '0')),
        rounded,
      )
    }
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    )
    if (dir) {
      await publication.screenshot({
        path: join(dir, 'publication-mobile.png'),
      })
      await page
        .getByRole('region', { name: 'Измерения политики' })
        .screenshot({ path: join(dir, 'managed-analysis-mobile.png') })
      await writeFile(
        join(dir, 'managed-analysis.json'),
        JSON.stringify(measured) + '\n',
      )
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    const manifestToggle = page.getByText('Манифест и параметры политик', {
      exact: true,
    })
    await manifestToggle.click()
    const displayed = JSON.parse(
      await page.locator('pre.bench-manifest').innerText(),
    )
    assert.deepEqual(displayed, run.review.manifest)
    await page.getByText(run.review.manifestSha256, { exact: true }).waitFor()
    if (dir)
      await manifestToggle
        .locator('..')
        .screenshot({ path: join(dir, 'managed-manifest.png') })
    await manifestToggle.click()
    const downloaded = page.waitForEvent('download')
    await page.getByRole('link', { name: /Скачать результат JSON/ }).click()
    const resultFile = await downloaded
    assert.equal(await resultFile.failure(), null)
    assert.deepEqual(
      JSON.parse(await readFile(await resultFile.path(), 'utf8')),
      run.outcome,
    )
    if (dir) {
      await shot('managed-stopped')
      await resultFile.saveAs(join(dir, 'managed-result.json'))
      await writeFile(join(dir, 'managed-run.json'), JSON.stringify(run) + '\n')
    }
    await page
      .getByLabel('Причина экспорта')
      .fill('Сохранить журналы остановленного прогона')
    await button('Собрать ZIP').click()
    const zipLink = page.getByRole('link', { name: /Скачать ZIP исследования/ })
    await zipLink.waitFor({ timeout: 90000 })
    const href = await zipLink.getAttribute('href')
    const artifacts = await (
      await page.request.get(
        base + '/v1/control/benchmark-runs/' + run.run.runId + '/artifacts',
      )
    ).json()
    const artifact = artifacts.find((a) => a.downloadUrl === href)
    assert.equal(artifact.requiresPayloadScope, false)
    const requested = page.waitForEvent('download')
    await zipLink.click()
    const zip = await requested
    const zipBytes = await readFile(await zip.path())
    assert.equal(
      createHash('sha256').update(zipBytes).digest('hex'),
      artifact.sha256,
    )
    if (dir) {
      await zip.saveAs(join(dir, 'managed-browser.zip'))
      await writeFile(
        join(dir, 'managed-export.json'),
        JSON.stringify(artifact) + '\n',
      )
    }
    await page.getByText('Инструменты', { exact: true }).click()
    await link('Ключи API').click()
    await button('Создать ключ').click()
    await page.getByLabel('Название ключа').fill('Доступ к GPU очереди')
    await page.getByLabel('Адрес producer').fill(manifest.lanes[0].producer)
    await page
      .getByLabel('Полномочие', { exact: true })
      .selectOption('events:publish')
    await page
      .getByLabel('Истекает по местному времени')
      .fill(new Date(Date.now() + 86400000).toISOString().slice(0, 16))
    await page
      .getByLabel('Причина выдачи')
      .fill('Проверка административной панели')
    await button('Выдать ключ').click()
    await page.getByRole('heading', { name: 'Новый ключ доступа' }).waitFor()
    assert.ok((await page.locator('main').innerText()).includes('bbk_'))
    await button('Закрыть').click()
    assert.ok(!(await page.locator('main').innerText()).includes('bbk_'))
    await button('Отозвать ключ').click()
    await page.getByLabel('Причина отзыва').fill('Проверка завершена')
    await button('Подтвердить отзыв').click()
    await page.getByText(/Отозван /).waitFor()
    await link('Пользователи').click()
    await button('Создать пользователя').waitFor()
    await shot('sc-002-users')
    await button('Создать пользователя').click()
    await page.getByLabel('Начальный пароль').waitFor()
    await shot('sc-003-new-account')
    await page.getByLabel('Логин', { exact: true }).fill('demo.operator')
    await page.getByLabel('Начальный пароль').fill(memberPass)
    await page.getByLabel('Имя', { exact: true }).fill('Оператор GPU')
    await page.getByLabel('Роль', { exact: true }).selectOption('operator')
    for (const scope of [...actor.scopes, 'events:read', 'deliveries:read'])
      await page.getByLabel(scope, { exact: true }).check()
    await page.getByLabel('Класс 2', { exact: true }).check()
    await page
      .getByLabel('Причина изменения')
      .fill('Демонстрация синтетического задания')
    await button('Создать учётную запись').click()
    await page.getByRole('button', { name: /Оператор GPU/ }).waitFor()
    await shot('sc-004-user')
    await button('Выйти').click()
    await login('demo.operator', memberPass)
    await link('Задания').click()
    await link('Новое задание').waitFor()
    await shot('sc-005-first-login')
    await page.locator('.identity-name').click()
    const updatedPassword = randomBytes(20).toString('hex')
    await page.getByLabel('Текущий пароль', { exact: true }).fill(memberPass)
    await page.getByLabel('Новый пароль', { exact: true }).fill(updatedPassword)
    const passwordChange = page.waitForResponse(
      (r) => r.url() === base + '/bff/v1/auth/password',
    )
    await button('Сменить пароль').click()
    assert.equal((await passwordChange).status(), 204)
    await button('Войти').waitFor()
    await shot('sc-006-password-changed')
    await login('demo.operator', updatedPassword)
    await page.locator('.identity-name').click()
    await page.getByRole('heading', { name: 'Изменить пароль' }).waitFor()
    await shot('sc-007-profile')
    await page.goto(base + '/users')
    const unavailable = page.getByRole('heading', {
      name: 'Страница недоступна',
    })
    await unavailable.waitFor()
    const denied = await page.request.get(base + '/bff/v1/control/users')
    assert.equal(denied.status(), 403)
    assert(!JSON.stringify(await denied.json()).includes('studio.owner'))
    await course.step(
      'SC-040',
      'operator',
      unavailable,
      'Оператор открыл управление пользователями по прямому адресу. API отклонил чтение списка.',
      { httpStatus: 403 },
    )
    await link('Задания').click()
    async function create(id, title) {
      await link('Новое задание').click()
      await page.getByLabel('Название', { exact: true }).waitFor()
      if (id === 'gpu-research-012') await shot('sc-009-new-draft')
      assert.equal(await page.getByLabel('Название', { exact: true }).getAttribute('maxlength'), '120')
      await page.getByLabel('Название', { exact: true }).fill(title)
      await page.getByText('Идентификатор и поток', { exact: true }).click()
      await page.getByLabel('Job ID', { exact: true }).fill(id)
      await page
        .getByLabel('Исполнитель', { exact: true })
        .fill('gpu-worker-01')
      await page.getByLabel('Входной файл расчёта').setInputFiles({
        name: 'mesh.in', mimeType: 'application/octet-stream', buffer: Buffer.from('abc'),
      })
      await page.waitForFunction(() => globalThis.document.querySelector('input[placeholder^="0x"]')?.value ===
        '0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
      await button('Ввести хеш').click()
      await page.getByLabel('Хеш входного задания').fill('0x' + 'f1'.repeat(32))
      await page.getByLabel('Единицы работы').fill('12')
      await page.getByLabel('Приоритет').selectOption('2')
      if (id === 'gpu-research-012') {
        const units = page.getByLabel('Единицы работы')
        await units.fill('0')
        await button('Сохранить черновик').focus()
        await page.keyboard.press('Enter')
        const invalid = page.getByText(
          'Введите целое положительное число без начальных нулей.',
          { exact: true },
        )
        await invalid.waitFor()
        assert.equal(
          await units.evaluate(
            (el) => el === globalThis.document.activeElement,
          ),
          true,
        )
        assert.equal(
          await units.getAttribute('aria-describedby'),
          await invalid.getAttribute('id'),
        )
        await course.step(
          'SC-039',
          'operator',
          units,
          'После отправки с клавиатуры фокус вернулся в ошибочное поле, связанное с пояснением.',
        )
        await units.fill('12')
        assert.equal(await invalid.count(), 0)
      }
      await button('Сохранить черновик').click()
      await page.getByRole('heading', { name: 'Карточка задания' }).waitFor()
    }
    await create('gpu-research-012', 'Проверка матрицы')
    await page
      .getByRole('heading', { name: 'Проверка матрицы', exact: true })
      .waitFor()
    await shot('sc-010-created')
    await page.reload()
    await page
      .getByRole('heading', { name: 'Проверка матрицы', exact: true })
      .waitFor()
    await shot('sc-011-reread')
    await link('Задания').click()
    await page.getByRole('link', { name: /Проверка матрицы/ }).waitFor()
    const row = page.getByRole('row').filter({ hasText: 'Проверка матрицы' })
    await row.getByText('Оператор GPU', {exact:true}).waitFor()
    await row.getByText('Черновик', {exact:true}).waitFor()
    await shot('sc-008-jobs')
    await page.getByRole('link', { name: /Проверка матрицы/ }).click()
    await link('Изменить').click()
    await page
      .getByLabel('Название', { exact: true })
      .fill('Проверка матрицы · обновлено')
    await page.getByLabel('Причина изменения').fill('Уточнено название')
    // A second authorized client commits a change after the first tab opened the editor.
    const apiContext = page.context().request
    const nonce = (
      await (await apiContext.get(base + '/bff/v1/auth/session')).json()
    ).csrfToken
    const draftId = new URL(page.url()).pathname.split('/')[2]
    const concurrent = await apiContext.patch(
      base + '/bff/v1/jobs/drafts/' + draftId,
      {
        headers: {
          origin: base,
          'x-csrf-token': nonce,
          'idempotency-key': randomUUID(),
        },
        data: {
          expectedRevision: '1',
          changes: { title: 'Параллельное изменение' },
          reason: 'Проверка версии',
        },
      },
    )
    assert.equal(concurrent.status(), 200)
    await button('Сохранить черновик').click()
    await button('Прочитать актуальную версию').click()
    await button('Использовать версию 2').waitFor()
    await shot('sc-012-conflict')
    await button('Использовать версию 2').click()
    assert.equal(
      await page.getByLabel('Название', { exact: true }).inputValue(),
      'Проверка матрицы · обновлено',
    )
    await button('Сохранить черновик').click()
    await page
      .getByRole('heading', { name: 'Проверка матрицы · обновлено' })
      .waitFor()
    await shot('sc-012-updated')
    await page.reload()
    await page
      .getByRole('heading', { name: 'Проверка матрицы · обновлено' })
      .waitFor()
    await shot('sc-013-reread')
    await button('Удалить черновик').click()
    await page
      .getByLabel('Причина', { exact: true })
      .fill('Завершена проверка редактирования')
    await shot('sc-014-delete-review')
    await button('Подтвердить').click()
    await page.getByRole('heading', { name: 'Заданий пока нет' }).waitFor()
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM job_drafts WHERE job_id='gpu-research-012'",
        )
        .get().n,
      0,
    )
    await service.restart()
    await page.reload()
    await page.getByRole('heading', { name: 'Заданий пока нет' }).waitFor()
    const absent = await apiContext.get(base + '/bff/v1/jobs/drafts/' + draftId)
    assert.equal(absent.status(), 404)
    await shot('sc-015-absent-after-restart')
    await create('gpu-batch-021', 'Синтетический расчёт GPU')
    await button('Опубликовать').click()
    await page
      .getByLabel('Причина', { exact: true })
      .fill('Передача задания на подпись')
    await shot('sc-016-publication')
    await page.route(
      '**/bff/v1/jobs/drafts/*/publish',
      async (route) => {
        const committed = await route.fetch()
        assert.equal(committed.status(), 202)
        await route.abort('connectionreset')
      },
      { times: 1 },
    )
    await button('Подтвердить').click()
    await button('Повторить команду').click()
    await page.getByRole('heading', { name: 'Состояние доставки', exact: true }).waitFor()
    await page.getByText('Подробности публикации', { exact: true }).click()
    await page.getByRole('heading', { name: 'Публикация зафиксирована локально', exact: true }).waitFor()
    assert.equal(await link('Изменить').count(), 0)
    assert.equal(await button('Удалить черновик').count(), 0)
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM outbox WHERE state='PENDING_SIGNATURE'",
        )
        .get().n,
      1,
    )
    await shot('sc-017-published')
    const flow = page.getByRole('region', { name: 'Журнал передачи', exact: true })
    await flow.getByRole('button', { name: /^Подготовка/ }).click()
    assert.equal(await flow.getByRole('button', { name: /^Подготовка/ }).getAttribute('aria-pressed'), 'true')
    await flow.getByRole('heading', { name: 'Ожидает подписи', exact: true }).waitFor()
    await page.getByText('Подробности публикации', { exact: true }).click()
    await shot('job-stages')
    if (dir) await flow.screenshot({ path: join(dir, 'job-stages-panel.png'), animations: 'disabled' })
    await flow.getByRole('button', { name: /^Получение/ }).focus()
    await page.keyboard.press('Space')
    await flow.getByRole('heading', { name: 'Получатель не подключён', exact: true }).waitFor()
    assert.equal(await flow.getByRole('button', { name: /^Получение/ }).getAttribute('aria-pressed'), 'true')
    await flow.getByRole('button', { name: /^Подготовка/ }).click()
    const published = db
      .prepare(
        'SELECT draft_id,revision,lower(hex(published_event_id)) AS event_id FROM job_drafts WHERE state=?',
      )
      .get('PUBLISHED')
    const recorded = JSON.parse(await readFile(new URL('../../../infra/evidence/job-ui-electra.json', import.meta.url), 'utf8')).view.event
    const eventId = '0x' + published.event_id
    const eventPath = '**/bff/v1/events/' + eventId
    const finalized = { ...recorded, eventId, authorizationResult: 'AUTHORIZED' }
    const included = { ...finalized.occurrences[0], chainState: 'INCLUDED' }
    delete included.finalizedAt
    delete included.finalityAnchor
    const pending = readerEvent.parse({ ...finalized, readyForDelivery: false,
      blockingReasons: ['NOT_FINALIZED', 'NO_VERIFIED_OCCURRENCE', 'PREFIX_PENDING'], occurrences: [included] })
    // These are explicit reader/consumer response fixtures for the real built UI.
    // They exercise the presentation guard, not a new network publication.
    let evidence = pending, readerUnavailable = false, localReceipt = { state: 'WAITING' }
    const consumerPath = '**/bff/v1/jobs/drafts/' + published.draft_id + '/consumer'
    await page.route(eventPath, route => route.fulfill(readerUnavailable
      ? { status: 503, json: { error: { code: 'READER_UNAVAILABLE' } } }
      : { json: evidence }))
    await page.route(consumerPath, route => route.fulfill({ json: consumerReceipt.parse(localReceipt) }))
    const refresh = flow.getByRole('button', { name: 'Обновить журнал' })
    const waiting = flow.getByText('Подпись и данные проверены. Ожидание финальности сети.', { exact: true })
    const observe = async (value, visible) => {
      evidence = readerEvent.parse(value)
      await refresh.click()
      await waiting.waitFor({ state: visible ? 'visible' : 'hidden' })
    }
    try {
      await observe(pending, true)
      if (dir) {
        await shot('job-waiting-for-finality')
        await flow.screenshot({ path: join(dir, 'job-waiting-for-finality-panel.png'), animations: 'disabled' })
        await writeFile(join(dir, 'job-waiting-for-finality-provenance.json'), JSON.stringify({
          evidenceScope: 'RECORDED_READER_OBSERVATION_REPLAY',
          liveNetworkObservation: false,
          capturedAt: new Date().toISOString(),
          sourceEvidence: 'infra/evidence/job-ui-electra.json',
          sourceEvidenceSha256: sha256Hex(await readFile(new URL('../../../infra/evidence/job-ui-electra.json', import.meta.url))),
          sourceComponent: 'apps/dashboard/web/ui/job-delivery.tsx',
          sourceComponentSha256: sha256Hex(await readFile(new URL('../web/ui/job-delivery.tsx', import.meta.url))),
          readerObservation: pending,
          consumerObservation: consumerReceipt.parse(localReceipt),
          files: ['job-waiting-for-finality.png', 'job-waiting-for-finality-panel.png'],
        }, null, 2) + '\n')
      }
      for (const [label, observation] of [
        ['unverified signature', { ...pending, verification: 'UNVERIFIED' }],
        ['invalid signature', { ...pending, verification: 'INVALID' }],
        ['conflicting verification', { ...pending, verification: 'CONFLICT' }],
        ['unauthorized producer', { ...pending, authorizationResult: 'UNAUTHORIZED' }],
        ['authorization not checked', { ...pending, authorizationResult: 'UNCHECKED' }],
        ['reader halted', { ...pending, blockingReasons: [...pending.blockingReasons, 'READER_HALTED'] }],
        ['conflict blocks delivery', { ...pending, blockingReasons: [...pending.blockingReasons, 'CONFLICT'] }],
        ['no observed inclusion', { ...pending, occurrences: [] }],
        ['orphaned block', { ...pending, occurrences: [{ ...included, chainState: 'ORPHANED' }] }],
        ['unknown data availability', { ...pending, occurrences: [{ ...included, availability: 'UNKNOWN' }] }],
        ['unavailable data', { ...pending, occurrences: [{ ...included, availability: 'UNAVAILABLE' }] }],
        ['corrupt data', { ...pending, occurrences: [{ ...included, availability: 'CORRUPT' }] }],
      ]) {
        // Observe the positive state first: a hidden assertion must not pass
        // merely because the previous asynchronous response has not arrived.
        await observe(pending, true)
        await flow.getByRole('button', { name: /Публикация.*Включено в блок/ }).waitFor()
        await observe(observation, false)
        t.diagnostic('JobDelivery suppresses finality message: ' + label)
      }
      await observe(pending, true)
      readerUnavailable = true
      await refresh.click()
      await flow.getByRole('alert').getByText('Источник данных reader временно недоступен.', { exact: true }).waitFor()
      // useRead retains the last valid snapshot on a transient HTTP failure.
      // The guard must honor the error even when the cached evidence is VALID.
      await flow.getByRole('button', { name: /Проверка.*Подлинность подтверждена/ }).waitFor()
      await waiting.waitFor({ state: 'hidden' })
      readerUnavailable = false
      await observe(pending, true)
      for (const acknowledged of [false, true]) {
        localReceipt = { state: 'WAITING' }
        await observe(pending, true)
        localReceipt = consumerReceipt.parse({ state: 'APPLIED', eventId, commitId: randomUUID(),
          committedAt: new Date().toISOString(), sequence: '1', jobState: 'CREATED', acknowledged })
        await refresh.click()
        await flow.getByRole('button', { name: acknowledged
          ? /Получение.*Доставка подтверждена/ : /Получение.*Сохранено получателем/ }).waitFor()
        await waiting.waitFor({ state: 'hidden' })
      }
      localReceipt = { state: 'WAITING' }
      await observe(pending, true)
      await observe(finalized, false)
      await flow.getByRole('button', { name: /Публикация.*Блок финализирован/ }).waitFor()
    } finally {
      await page.unroute(eventPath)
      await page.unroute(consumerPath)
      await refresh.click()
    }
    const snapshot = () =>
      db
        .prepare(
          'SELECT lower(hex(event_id)) AS event_id,lower(hex(payload_hash)) AS payload_hash,state FROM outbox',
        )
        .all()
    const before = snapshot()
    const route = base + '/bff/v1/jobs/drafts/' + published.draft_id
    const headers = () => ({
      origin: base,
      'x-csrf-token': nonce,
      'idempotency-key': randomUUID(),
      'x-operation-reason': 'qualification',
    })
    const edit = await apiContext.patch(route, {
      headers: headers(),
      data: {
        expectedRevision: String(published.revision),
        changes: { title: 'Закрытое задание' },
        reason: 'Проверка запрета после публикации',
      },
    })
    const removal = await apiContext.delete(
      route + '?expectedRevision=' + published.revision,
      { headers: headers() },
    )
    assert.equal(edit.status(), 409)
    assert.equal(removal.status(), 409)
    assert.deepEqual(snapshot(), before)
    assert.equal(before[0].event_id, published.event_id)
    if (dir)
      await writeFile(
        join(dir, 'local-crud.json'),
        JSON.stringify(
          {
            manifestDigest: manifest.digest,
            deletedDraftId: draftId,
            readAfterProducerRestart: absent.status(),
            publishedDraftId: published.draft_id,
            revision: String(published.revision),
            eventId: '0x' + published.event_id,
            payloadHash: '0x' + before[0].payload_hash,
            rowsInOutbox: before.length,
            outboxState: before[0].state,
            editAfterPublish: edit.status(),
            deleteAfterPublish: removal.status(),
            passwordChangeStatus: 204,
            capturedAt: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
      )

    await page.setViewportSize({ width: 390, height: 844 })
    await button('Меню').click()
    await page.locator('.identity-name').click()
    await page.getByRole('heading', { name: 'Изменить пароль' }).waitFor()
    await button('Меню').click()
    await link('Задания').click()
    await page.getByRole('link', { name: /Синтетический расчёт GPU/ }).waitFor()
    await shot('jobs-mobile')
    await course.step(
      'SC-038',
      'operator',
      page.getByRole('link', { name: /Синтетический расчёт GPU/ }),
      'Каталог заданий после перехода через мобильное меню.',
    )
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 })
      assert(
        await page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.innerWidth,
        ),
      )
    }
    await control.query(
      "UPDATE control.sessions SET idle_expires_at=statement_timestamp()-interval '1 second' WHERE user_id=(SELECT id FROM control.users WHERE normalized_login='demo.operator') AND revoked_at IS NULL",
    )
    const expired = page.waitForResponse(
      (r) => r.status() === 401 && r.url().includes('/bff/v1/'),
    )
    await button('Обновить').click()
    await expired
    await button('Войти').waitFor()
    await shot('sc-041-session-expired')
    const expiredMessage = page.getByText(
      'Сессия завершилась. Войдите, чтобы продолжить работу.',
    )
    await expiredMessage.waitFor()
    assert.equal(await page.getByRole('navigation').count(), 0)
    await course.step(
      'SC-041',
      'operator',
      expiredMessage,
      'Истёк срок бездействия на сервере. Для защищённого чтения требуется новый вход.',
      { httpStatus: 401 },
    )
    await login('demo.operator', updatedPassword)
    await button('Меню').click()
    const loggedOut = page.waitForResponse(
      (r) => r.url() === base + '/bff/v1/auth/logout',
    )
    await button('Выйти').click()
    assert.equal((await loggedOut).status(), 204)
    await button('Войти').waitFor()
    assert.equal(
      (await page.request.get(base + '/bff/v1/auth/session')).status(),
      401,
    )
    assert.equal(await page.getByRole('navigation').count(), 0)
    await course.step(
      'SC-044',
      'гость',
      button('Войти'),
      'После выхода защищённая сессия недоступна. Отображается пустая форма входа.',
      { logoutStatus: 204, sessionStatus: 401 },
    )
    if (net) {
      const evidence = db
        .prepare(
          `SELECT d.draft_id AS draftId,d.job_id AS jobId,d.executor_id AS executorId,d.requested_units AS requestedUnits,
        '0x'||lower(hex(d.published_event_id)) AS eventId,'0x'||lower(hex(d.task_digest)) AS taskDigest,
        '0x'||lower(hex(o.payload_hash)) AS payloadHash,r.operation_id AS operationId,o.state AS outboxState
        FROM job_drafts d JOIN outbox o ON o.event_id=d.published_event_id JOIN job_command_receipts r ON r.event_id=o.event_id AND r.action='PUBLISH' WHERE d.state='PUBLISHED'`,
        )
        .all()
      assert.equal(evidence.length, 1)
      await writeFile(
        join(net, 'ui-draft.json'),
        JSON.stringify(
          { ...evidence[0], manifestDigest: manifest.digest },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      )
    }
    assert.deepEqual(errs, [])
    await course.finish()
  },
)
