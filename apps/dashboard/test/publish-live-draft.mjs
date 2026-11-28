// Interactive product paths on a disposable installation. Browser credentials and cookies stay in memory.
import assert from 'node:assert/strict'
import process from 'node:process'
import { writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { chromium } from 'playwright-core'
export async function publishLiveDraft(origin, draftId, login, password) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH
      ? { executablePath: process.env.BB_CHROMIUM_PATH }
      : {}),
  })
  try {
    const page = await browser.newPage({ locale: 'ru-RU' })
    page.setDefaultTimeout(15000)
    await page.goto(origin)
    await page.getByLabel('Логин', { exact: true }).fill(login)
    await page.getByLabel('Пароль', { exact: true }).fill(password)
    const signedIn = page.waitForResponse(
      (r) => r.url() === origin + '/bff/v1/auth/login',
    )
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
    assert.equal((await signedIn).status(), 200)
    await page.goto(origin + '/jobs/' + draftId)
    await page
      .getByRole('button', { name: 'Опубликовать', exact: true })
      .click()
    await page
      .getByLabel('Причина', { exact: true })
      .fill('Проверка публикации')
    const reply = page.waitForResponse(
      (r) =>
        r.url() === origin + '/bff/v1/jobs/drafts/' + draftId + '/publish' &&
        r.request().method() === 'POST',
    )
    await page.getByRole('button', { name: 'Подтвердить', exact: true }).click()
    const res = await reply
    assert.equal(res.status(), 202)
    const receipt = await res.json()
    await page
      .getByRole('heading', { name: 'Публикация зафиксирована локально' })
      .waitFor()
    const evidence = page.getByRole('heading', {
      name: 'Квитанция приёма publisher',
    })
    // Manual refresh is the same action available to the operator.
    for (let n = 0; n < 30 && !(await evidence.isVisible()); n++) {
      const refresh = page.waitForResponse(
        (r) =>
          r.url() === origin + '/bff/v1/jobs/drafts/' + draftId &&
          r.request().method() === 'GET',
      )
      await page.getByRole('button', { name: 'Проверить состояние' }).click()
      assert.equal((await refresh).status(), 200)
      await page.getByRole('button', { name: 'Проверить состояние' }).waitFor()
      await page.waitForTimeout(250)
    }
    await evidence.waitFor()
    await page.getByText('QUEUED', { exact: true }).waitFor()
    const result = { eventId: receipt.eventId }
    if (process.env.BB_TEST_LOCAL_ELECTRA_RESULT) {
      const name = 'admission-receipt.png'
      const bytes = await page.locator('.publication').screenshot()
      await writeFile(
        join(dirname(process.env.BB_TEST_LOCAL_ELECTRA_RESULT), name),
        bytes,
        { flag: 'wx' },
      )
      result.screenshot = {
        name,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
    }
    return result
  } finally {
    await browser.close()
  }
}
