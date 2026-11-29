import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

// Exercise the actual Next router, browser history and editor. All drafts are
// restored through the real BFF; no routing or policy endpoint is mocked.
export async function checkPolicyNavigation(page, { evidenceDir } = {}) {
  const field = page.getByLabel('Стандартный срок, мс', { exact: true })
  const reason = page.getByLabel('Причина изменения', { exact: true })
  const original = await field.inputValue()
  const path = page.url()
  await field.fill('91001')
  await reason.fill('Несохранённое изменение для проверки навигации')
  await page.getByText('Есть несохранённые изменения политики.', { exact: true }).waitFor()
  async function dismiss(action) {
    const dialog = page.waitForEvent('dialog')
    const operation = action()
    const prompt = await dialog
    assert(['confirm', 'beforeunload'].includes(prompt.type()))
    if (prompt.type() === 'confirm') assert.match(prompt.message(), /несохранённые изменения/)
    await prompt.dismiss()
    await operation
    await page.waitForURL(path)
    assert.equal(await field.inputValue(), '91001')
  }
  await dismiss(() => page.locator('a.brand').click())
  await dismiss(() => page.evaluate(() => globalThis.history.back()))
  await dismiss(() => page.getByRole('button', { name: 'Обновить', exact: true }).click())
  await dismiss(() => page.reload({ timeout: 3000 }).catch(() => undefined))
  const accepted = page.waitForEvent('dialog')
  const click = page.locator('a.brand').click()
  await (await accepted).accept()
  await click
  await page.waitForURL('**/method')
  await page.getByRole('heading', { name: /Стоимость и сроки\./ }).waitFor()
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true })
    await page.screenshot({ path: join(evidenceDir, 'method-svg-mobile.png'), animations: 'disabled' })
  }
  await page.goBack()
  await field.waitFor()
  assert.equal(await field.inputValue(), original, 'cancelled local edits must not become a saved policy')
  await field.fill('91001')
  await dismiss(() => page.evaluate(() => globalThis.history.forward()))
  await field.fill(original)
  await reason.fill('')
  await page.getByText('Есть несохранённые изменения политики.', { exact: true }).waitFor({ state: 'hidden' })
  const unexpected = []
  const listener = async (dialog) => {
    unexpected.push(dialog.type() + ': ' + dialog.message())
    await dialog.dismiss()
  }
  page.on('dialog', listener)
  return async () => {
    await page.waitForFunction(() => {
      const label = [...globalThis.document.querySelectorAll('label')].find((item) => item.textContent === 'Причина изменения')
      return label && globalThis.document.getElementById(label.htmlFor)?.value === ''
    })
    page.off('dialog', listener)
    assert.deepEqual(unexpected, [], 'a successful durable save must not prompt for discarded edits')
  }
}
