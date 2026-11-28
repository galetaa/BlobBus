import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import process from 'node:process'
export async function editProfileInTwoSessions(
  t,
  { origin, password, workspace, eventId },
) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BB_CHROMIUM_PATH
      ? { executablePath: process.env.BB_CHROMIUM_PATH }
      : {}),
  })
  t.after(() => browser.close())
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
  await mobile.getByRole('button', { name: 'Сохранить профиль' }).click()
  await mobile
    .getByRole('alert')
    .filter({ hasText: 'Другой пользователь' })
    .waitFor()
  await mobile.getByRole('button', { name: 'Перечитать профиль' }).click()
  const compare = mobile.getByRole('button', { name: /Сравнил, применить/ })
  await compare.waitFor()
  assert.equal(await field(mobile).inputValue(), 'С телефона')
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
  await desktop
    .getByRole('link', { name: 'Рабочие пространства', exact: true })
    .click()
  await desktop.getByRole('button', { name: 'Создать представление' }).click()
  await desktop.getByLabel('Название представления').fill('Общий срез GPU')
  await desktop.getByLabel('Видимость').selectOption('WORKSPACE')
  await desktop.getByRole('button', { name: 'Сохранить запись' }).click()
  await desktop.getByRole('heading', { name: 'Общий срез GPU' }).waitFor()
  await mobile.goto(origin + '/workspaces')
  await mobile.getByRole('heading', { name: 'Общий срез GPU' }).waitFor()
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
}
