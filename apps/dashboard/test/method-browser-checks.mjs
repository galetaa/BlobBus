import assert from 'node:assert/strict'
import { join } from 'node:path'
import { URL } from 'node:url'

/** Runs against the existing authenticated BFF, database and imported benchmark. */
export async function methodBrowserChecks({ page, base, dir }) {
  const previousUrl = page.url()
  const previousViewport = page.viewportSize()
  const runId = new URL(previousUrl).pathname.split('/').at(-1)
  const response = await page.request.get(base + '/v1/control/benchmark-runs/' + runId + '/analysis')
  assert.equal(response.status(), 200)
  const analysis = await response.json()
  const method = analysis.policies.find((policy) => policy.preset === 'blobbus_v1')
  assert.ok(method, 'the imported comparison contains a real BlobBus result')
  try {
    for (const legacyPath of ['/', '/method', '/overview', '/home']) {
      const redirect = await page.request.get(base + legacyPath, { maxRedirects: 0 })
      assert.equal(redirect.status(), 307)
      assert.equal(redirect.headers().location, '/jobs')
    }
    await page.goto(base + '/jobs')
    await page.getByRole('heading', { name: 'Задания', exact: true }).waitFor()
    assert.equal(await page.getByRole('link', { name: 'Метод BlobBus', exact: true }).count(), 0)
    assert.equal(await page.getByText('Локальный стенд', { exact: false }).count(), 0)
    assert.equal(await page.getByText('HTTP без шифрования', { exact: false }).count(), 0)
    await page.getByRole('link', { name: 'Исследования', exact: true }).click()
    await page.getByRole('heading', { name: 'Сравнение с BlobBus', exact: true }).waitFor()
    await page.getByLabel('Сохранённый прогон', { exact: true }).selectOption(runId)
    await page.getByLabel('С чем сравнить BlobBus', { exact: true }).waitFor()
    await page.waitForFunction((expected) =>
      globalThis.document.querySelector('.method-verdict-cost strong')?.textContent.replace(/\s/g, '') === expected,
    BigInt(method.finalizedWei).toString())
    assert.equal(await page.locator('.method-cost-row').count(), analysis.policies.length)
    await page.getByText('Модельный прогон', { exact: true }).waitFor()
    if (method.completeness !== 'COMPLETE' || method.financialStatus !== 'SETTLED') {
      await page.getByRole('heading', { name: 'Сравнение стоимости пока неполное' }).waitFor()
      assert.doesNotMatch(await page.locator('.method-verdict').innerText(), /[0-9]+[,.][0-9]+%/)
    }
    await page.getByLabel('С чем сравнить BlobBus', { exact: true }).selectOption('calldata_batched_v1')
    await page.getByRole('columnheader', { name: 'B1 · Пакетный Calldata' }).waitFor()
    await page.getByLabel('Подключение и источники данных', { exact: true }).click()
    await page.getByText('Идентификаторы и источник проверки', { exact: true }).click()
    await page.getByLabel('Контекст сети и источников', { exact: true }).getByText('SHA-256 манифеста', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Закрыть подключение', exact: true }).click()
    await page.evaluate(() => globalThis.document.fonts.ready)
    await page.evaluate(() => globalThis.scrollTo(0, 0))
    if (dir) {
      await page.screenshot({ path: join(dir, 'research-workspace-desktop.png'), animations: 'disabled' })
      await page.screenshot({ path: join(dir, 'research-workspace-desktop-full.png'), fullPage: true, animations: 'disabled' })
      await page.locator('.method-evidence').screenshot({ path: join(dir, 'method-evidence-desktop.png'), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 360, height: 800 })
    await page.evaluate(() => globalThis.scrollTo(0, 0))
    if (dir) {
      await page.screenshot({ path: join(dir, 'research-workspace-mobile.png'), animations: 'disabled' })
      await page.screenshot({ path: join(dir, 'research-workspace-mobile-full.png'), fullPage: true, animations: 'disabled' })
    }
    assert.ok(await page.evaluate(() =>
      globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ), 'research workspace reflows at 360px without page overflow')
    await page.getByRole('button', { name: 'Меню', exact: true }).click()
    await page.getByRole('link', { name: 'Задания', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Меню', exact: true }).getAttribute('aria-expanded'), 'true')
    await page.getByRole('button', { name: 'Меню', exact: true }).click()
    await page.setViewportSize(previousViewport)
    await page.goto(base + '/benchmarks?source=LOCAL_EL_CL')
    await page.getByRole('heading', { name: 'Локальная сеть EL/CL', exact: true }).waitFor()
    await page.getByText('Для этого источника ещё не настроен сетевой стенд.', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Запустить сетевой прогон B7', exact: true }).count(), 0)
    await page.getByRole('heading', { name: 'Сетевой запуск требует доступа оператора', exact: true }).waitFor()
    if (dir) await page.screenshot({ path: join(dir, 'network-disabled-desktop.png'), fullPage: true, animations: 'disabled' })
    await page.getByRole('button', { name: /^Testnet/ }).click()
    await page.getByRole('heading', { name: 'Testnet', exact: true }).waitFor()
    await page.getByText('Для этого источника ещё не настроен сетевой стенд.', { exact: true }).waitFor()
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), 'network source panel reflows at 360px')
    if (dir) await page.screenshot({ path: join(dir, 'network-disabled-mobile.png'), fullPage: true, animations: 'disabled' })
    await page.setViewportSize(previousViewport)
    await page.goto(base + '/benchmarks/research')
    await page.getByRole('heading', { name: 'Исследование метода', exact: true }).waitFor()
    await page.getByRole('heading', { name: 'Что даёт каждый механизм BlobBus', exact: true }).waitFor()
    await page.getByText('Модельные данные · диагностический прогон', { exact: true }).waitFor()
    const factors = page.getByLabel('Изменяемый фактор', { exact: true })
    await factors.waitFor()
    assert.equal(await factors.locator('option').count(), 24, 'research exposes the declared 24 one-factor configurations')
    assert.ok(await page.getByLabel('Сценарий исследования', { exact: true }).locator('option').filter({ hasText: /W6/ }).count() > 0)
    assert.ok(await page.getByLabel('Сценарий исследования', { exact: true }).locator('option').filter({ hasText: /W7/ }).count() > 0)
    if (dir) await page.screenshot({ path: join(dir, 'research-catalog-desktop.png'), fullPage: true, animations: 'disabled' })
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), 'research catalog reflows at 360px')
    if (dir) await page.screenshot({ path: join(dir, 'research-catalog-mobile.png'), fullPage: true, animations: 'disabled' })
  } catch (error) {
    if (dir) await page.screenshot({ path: join(dir, 'method-failure.png'), fullPage: true, animations: 'disabled' })
    throw error
  } finally {
    await page.setViewportSize(previousViewport)
    await page.goto(previousUrl)
    await page.getByRole('heading', { name: 'Сравнение политик', exact: true }).waitFor()
  }
}
