import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { dispatchTick } from '../../publisher/dist/dispatch-worker.js'

export async function runtimeChecks({
  base,
  page,
  dispatch,
  lease,
  network,
  dir,
}) {
  const session = await (
    await page.request.get(base + '/bff/v1/auth/session')
  ).json()
  const state = async () =>
    (await page.request.get(base + '/bff/v1/runtime')).json()
  const ops = []
  const missing = {
    ...network,
    rpc: async (method, params) =>
      ['eth_getTransactionReceipt', 'eth_getTransactionByHash'].includes(method)
        ? null
        : network.rpc(method, params),
  }
  const tick = (n = missing) => dispatchTick(dispatch, lease, n)
  const post = (action, body, key = randomUUID(), extra = {}) =>
    page.request.post(base + '/bff/v1/runtime/' + action, {
      headers: {
        origin: base,
        'x-csrf-token': session.csrfToken,
        'idempotency-key': key,
        ...extra,
      },
      data: body,
    })
  async function request(action, target, extra = {}) {
    const snap = await state()
    const body = {
      appId: snap.appId,
      expectedRevision: snap.revision,
      target,
      reason: 'Проверка ' + target,
      ...extra,
    }
    const r = await post(action, body)
    assert.equal(r.status(), 202, JSON.stringify(await r.json()))
    const op = await r.json()
    assert.equal(op.status, 'PENDING')
    assert.equal(op.statusUrl, r.headers().location)
    assert.equal(op.statusUrl, '/bff/v1/runtime/operations/' + op.operationId)
    return op
  }
  async function outcome(id) {
    for (let i = 0; i < 140; i++) {
      const r = await page.request.get(
        base + '/bff/v1/runtime/operations/' + id,
      )
      assert.equal(r.status(), 200)
      const op = await r.json()
      if (op.status !== 'PENDING') {
        ops.push(op)
        return op
      }
      await delay(30)
    }
    assert.fail('Runtime command remained pending')
  }
  async function change(action, target, n) {
    const accepted = await request(action, target)
    if (action === 'resume')
      assert.equal((await tick(n)).state, 'RESUME_CHECKED')
    const op = await outcome(accepted.operationId)
    assert.equal(op.status, 'SUCCEEDED', op.error)
    return op.result
  }
  return {
    tick,
    change,
    state,
    async prepared() {
      await page.goto(base + '/streams/dispatch')
      const button = (name) => page.getByRole('button', { name, exact: true })
      await button('Приостановить отправку').click()
      const dialog = page.getByRole('dialog')
      await dialog
        .getByLabel('Причина команды')
        .fill('Проверка неподписанного резерва')
      const path = base + '/bff/v1/runtime/pause'
      const lost = page.waitForRequest(
        (r) => r.url() === path && r.method() === 'POST',
      )
      let accepted
      await page.route(
        path,
        async (route) => {
          const r = await route.fetch()
          assert.equal(r.status(), 202)
          accepted = await r.json()
          await route.abort()
        },
        { times: 1 },
      )
      await dialog.getByRole('button', { name: 'Подтвердить команду' }).click()
      const sent = await lost
      await button('Уточнить результат команды').waitFor()
      for (let i = 0; i < 80 && !accepted; i++) await delay(40)
      assert.equal(accepted.status, 'PENDING')
      await page.reload()
      await page.getByText(/Отправка в сеть · пауза установлена/).waitFor()
      const op = await outcome(accepted.operationId)
      assert.equal(op.result.dispatchPaused, true)
      assert.equal(op.result.intakePaused, false)
      const key = sent.headers()['idempotency-key'],
        body = sent.postDataJSON()
      const replay = await post('pause', body, key)
      assert.equal(replay.status(), 200)
      assert.equal((await replay.json()).operationId, op.operationId)
      assert.equal(
        (await post('pause', { ...body, target: 'both' }, key)).status(),
        409,
      )
      assert.equal((await post('pause', body)).status(), 409)
      assert.equal((await post('pause', { ...body, raw: true })).status(), 400)
      assert.equal(
        (
          await post('pause', { ...body, appId: '0x' + 'ab'.repeat(32) })
        ).status(),
        403,
      )
      assert.equal(
        (
          await post('resume', body, randomUUID(), { 'x-csrf-token': 'wrong' })
        ).status(),
        403,
      )
      assert.equal((await tick()).state, 'DISPATCH_PAUSED')
    },
    async signed() {
      const held = await change('pause', 'both')
      assert.equal(held.signedAttempts, '1')
      assert.equal(held.intakePaused, true)
      const pending = await request('resume', 'both')
      assert.equal((await state()).dispatchPaused, true)
      const superseded = await change('pause', 'intake')
      assert.equal(superseded.dispatchPaused, true)
      assert.equal(
        (await outcome(pending.operationId)).error,
        'RUNTIME_CHANGED',
      )
      const mismatched = await request('resume', 'dispatch')
      assert.equal(
        (
          await tick({
            ...missing,
            checkDeployment: async () => {
              throw new Error('DEPLOYMENT_MISMATCH')
            },
          })
        ).state,
        'RESUME_CHECKED',
      )
      assert.equal(
        (await outcome(mismatched.operationId)).error,
        'DEPLOYMENT_MISMATCH',
      )
      assert.equal((await state()).dispatchPaused, true)
    },
    async unknown() {
      const paused = await change('pause', 'dispatch')
      assert.equal(paused.dispatchPaused, true)
      assert.equal((await tick()).state, 'DISPATCH_PAUSED')
      const unknown = await state()
      assert.equal(unknown.unknownAttempts, '1')
      const list = await page.request.get(base + '/bff/v1/attempts')
      assert.equal(list.status(), 200)
      const {
        items: [selected],
      } = await list.json()
      assert.equal(selected.state, 'UNKNOWN')
      const detail = base + '/bff/v1/attempts/' + selected.attemptId
      const view = await (await page.request.get(detail)).json()
      assert.equal(view.txHash, selected.txHash)
      assert.deepEqual(view.hashes, [
        { generation: selected.generation, txHash: selected.txHash },
      ])
      assert.deepEqual(view.reasonCodes, ['OUTCOME_UNKNOWN'])
      assert(BigInt(view.reservedWei) > 0n)
      assert(
        !/raw_transaction|rawTransaction|network_bytes|networkBytes|payload|signature/i.test(
          JSON.stringify(view),
        ),
      )
      await page.goto(base + '/events/attempts')
      await page.getByRole('link', { name: /UNKNOWN · nonce/ }).click()
      const selectedUrl = base + '/events/attempts/' + selected.attemptId
      await page.waitForURL(selectedUrl)
      await page.getByRole('link', { name: 'Открыть состав пакета' }).click()
      const batchResponse = await page.request.get(
        base + '/bff/v1/batches/' + view.batchId,
      )
      assert.equal(batchResponse.status(), 200)
      const batch = await batchResponse.json()
      assert.equal(batch.batchId, view.batchId)
      assert.equal(batch.messageCount, 2)
      assert.equal(batch.batchStatus, 'VALID')
      assert.equal(batch.availability, 'AVAILABLE')
      assert.equal(batch.verificationPending, false)
      assert(batch.members.every((m) => m.recordResult === 'VALID'))
      assert.deepEqual(
        batch.members.map((m) => m.recordIndex),
        [0, 1],
      )
      assert.equal(new Set(batch.members.map((m) => m.eventId)).size, 2)
      assert(
        !/payload|signature|rawTransaction|batchBytes/i.test(
          JSON.stringify(batch),
        ),
      )
      await page.getByRole('heading', { name: 'Записи пакета (2)' }).waitFor()
      for (const member of batch.members)
        await page.getByText(member.eventId, { exact: true }).waitFor()
      assert.equal(
        await page.getByRole('link', { name: 'Открыть событие' }).count(),
        0,
      )
      assert(
        await page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.innerWidth,
        ),
        'Batch page must fit mobile viewport',
      )
      await page.goto(selectedUrl)
      await page
        .getByLabel('Причина сверки')
        .fill('Проверка после потери ответа')
      let accepted
      const path = detail + '/reconcile'
      await page.route(
        path,
        async (route) => {
          const r = await route.fetch()
          assert.equal(r.status(), 202, JSON.stringify(await r.json()))
          accepted = await r.json()
          await route.abort()
        },
        { times: 1 },
      )
      const posted = page.waitForRequest(
        (r) => r.url() === path && r.method() === 'POST',
      )
      await page
        .getByRole('button', { name: 'Уточнить отправку', exact: true })
        .click()
      const sent = await posted
      await page.getByRole('alert').waitFor()
      const reqBody = sent.postDataJSON()
      const headers = {
        origin: base,
        'x-csrf-token': session.csrfToken,
        'idempotency-key': sent.headers()['idempotency-key'],
      }
      const repeat = async (body, extra = {}) =>
        page.request.post(path, {
          data: body,
          headers: { ...headers, ...extra },
        })
      assert.equal(
        (await repeat({ ...reqBody, reason: 'Иная причина' })).status(),
        409,
      )
      assert.equal(
        (await repeat({ ...reqBody, state: 'FINALIZED' })).status(),
        400,
      )
      assert.equal(
        (await repeat(reqBody, { 'idempotency-key': randomUUID() })).status(),
        409,
      )
      await page.reload()
      await page.getByText('Сверка принята', { exact: true }).waitFor()
      const methods = []
      const before = (
        await dispatch.db.query(
          'SELECT count(*) n FROM publisher.tx_send_observations',
        )
      ).rows[0].n
      const result = await tick({
        ...missing,
        sign: async () => assert.fail('Signing during reconciliation'),
        rpc: async (method, params) => {
          methods.push(method)
          assert.notEqual(method, 'eth_sendRawTransaction')
          if (
            ['eth_getTransactionByHash', 'eth_getTransactionReceipt'].includes(
              method,
            )
          )
            assert.deepEqual(params, [selected.txHash])
          return missing.rpc(method, params)
        },
      })
      assert.equal(result.state, 'ATTEMPT_CHECKED')
      assert(methods.includes('eth_getTransactionCount'))
      assert(methods.includes('eth_getTransactionReceipt'))
      await page
        .getByText('Сверка завершена · UNKNOWN', { exact: true })
        .waitFor()
      if (dir) {
        const result = page.getByText('Сверка завершена · UNKNOWN', {
          exact: true,
        })
        await result.scrollIntoViewIfNeeded()
        assert(
          await page.evaluate(
            () =>
              globalThis.document.documentElement.scrollWidth <=
              globalThis.innerWidth,
          ),
          'Attempt page must fit mobile viewport',
        )
        await page.screenshot({ path: join(dir, 'attempt-result.png') })
      }
      const replay = await repeat(reqBody)
      assert.equal(replay.status(), 200)
      const outcome = await replay.json()
      assert.equal(outcome.operationId, accepted.operationId)
      assert.equal(outcome.result.txHash, selected.txHash)
      assert.equal(outcome.result.state, 'UNKNOWN')
      assert.equal(
        (
          await dispatch.db.query(
            'SELECT count(*) n FROM publisher.tx_send_observations',
          )
        ).rows[0].n,
        before,
      )
      assert.deepEqual(await (await page.request.get(detail)).json(), {
        ...view,
        lastOperationId: outcome.operationId,
      })
      if (dir)
        await writeFile(
          join(dir, 'attempt-reconciliation.json'),
          JSON.stringify(
            {
              source: 'LOCAL_POSTGRESQL_CHROMIUM_FIXED_RPC',
              view,
              batch,
              operation: outcome,
              methods,
              lostResponseRecovered: true,
            },
            null,
            2,
          ) + '\n',
        )

      await page.goto(base + '/streams/dispatch')
      await page
        .getByRole('button', { name: 'Возобновить отправку', exact: true })
        .click()
      const dialog = page.getByRole('dialog')
      await dialog
        .getByText('Попыток с неизвестным исходом (UNKNOWN)')
        .waitFor()
      assert.equal(
        await dialog
          .locator('dt')
          .filter({ hasText: '(UNKNOWN)' })
          .locator('xpath=following-sibling::dd[1]')
          .innerText(),
        '1',
      )
      if (dir) await page.screenshot({ path: join(dir, 'runtime-review.png') })
      await dialog.getByRole('button', { name: 'Отмена' }).click()
      return unknown
    },
    async end(settled, unknown) {
      const stateAfter = await state()
      assert.equal(stateAfter.unknownAttempts, '0')
      assert.equal(stateAfter.dispatchPaused, true)
      await page.goto(base + '/streams/dispatch')
      const confirm = page.getByRole('dialog')
      await page
        .getByRole('button', { name: 'Возобновить оба процесса', exact: true })
        .click()
      await confirm
        .getByLabel('Причина команды')
        .fill('Возобновление после финализированной квитанции')
      const latest = await change('pause', 'both')
      const stale = page.waitForResponse(
        (r) =>
          r.url() === base + '/bff/v1/runtime/resume' &&
          r.request().method() === 'POST',
      )
      await confirm.getByRole('button', { name: 'Подтвердить команду' }).click()
      assert.equal((await stale).status(), 409)
      await page.getByRole('button', { name: 'Пересмотреть команду' }).click()
      assert.equal(
        await confirm.getByLabel('Причина команды').inputValue(),
        'Возобновление после финализированной квитанции',
      )
      await confirm.getByText(latest.revision, { exact: true }).waitFor()
      const submitted = page.waitForResponse(
        (r) =>
          r.url() === base + '/bff/v1/runtime/resume' &&
          r.request().method() === 'POST',
      )
      await confirm.getByRole('button', { name: 'Подтвердить команду' }).click()
      const accepted = await submitted
      assert.equal(accepted.status(), 202)
      const operation = await accepted.json()
      assert.equal((await state()).dispatchPaused, true)
      assert.equal(
        (
          await tick({
            ...missing,
            rpc: (method, params) =>
              method === 'eth_getTransactionCount'
                ? Promise.resolve('0x1')
                : missing.rpc(method, params),
          })
        ).state,
        'RESUME_CHECKED',
      )
      const resumed = await outcome(operation.operationId)
      assert.equal(resumed.result.dispatchPaused, false)
      assert.equal(resumed.result.intakePaused, false)
      await page.getByText(/Приём и отправка · работа возобновлена/).waitFor()
      await page.getByText('Квитанция команды', { exact: true }).click()
      await page
        .getByText('Возобновление после финализированной квитанции', {
          exact: true,
        })
        .waitFor()
      if (dir)
        await writeFile(
          join(dir, 'runtime-commands.json'),
          JSON.stringify(
            {
              source: 'LOCAL_POSTGRESQL_CHROMIUM_FIXED_RPC',
              unknown,
              stateAfter,
              finalizedWei: settled.finalizedWei,
              operations: ops,
            },
            null,
            2,
          ) + '\n',
        )
    },
  }
}
