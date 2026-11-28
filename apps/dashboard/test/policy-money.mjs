import { runtimeChecks } from './runtime-control.mjs'
import { Buffer } from 'node:buffer'
import {
  hashEvent,
  hashPayload,
} from '../../../packages/protocol/dist/index.js'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { DispatchStore } from '../../publisher/dist/dispatch-store.js'
import { dispatchTick } from '../../publisher/dist/dispatch-worker.js'
import { broadcast } from '../../publisher/dist/broadcast.js'
import { prepareReplacement } from '../../publisher/dist/replacement.js'
import { provisionSender } from '../../publisher/dist/sender-account.js'

export async function checkPolicyMoney({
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
}) {
  const button = (name) => page.getByRole('button', { name, exact: true })
  const reason = page.getByLabel('Причина изменения', { exact: true })
  const budget = async () => {
    const r = await page.request.get(base + '/bff/v1/sender-budget')
    assert.equal(r.status(), 200)
    return (await r.json()).budget
  }
  const initial = await budget()
  assert.equal(initial.limits.totalBudgetWei, '1')
  const huge = '9007199254740993123456'
  await page.goto(base + '/streams/policy')
  await reason.fill('Изменить денежные ограничения')
  await button('Создать черновик на основе версии 2').click()
  const budgetField = page.getByLabel('Общий бюджет, wei', { exact: true })
  const units = page.getByLabel('Единицы денежных сумм', { exact: true })
  await units.selectOption('scaled')
  const eth = page.getByLabel('Общий бюджет, ETH', { exact: true })
  await eth.fill('9007,1992547409931234567')
  await reason.fill('Проверка точности')
  await button('Сохранить черновик').click()
  await page.getByText(/Введите точное неотрицательное значение/).waitFor()
  await eth.fill('9007,199254740993123456')
  await units.selectOption('wei')
  assert.equal(await budgetField.inputValue(), huge)
  await page
    .getByLabel('Предел комиссии, wei за gas', { exact: true })
    .fill('21')
  await page
    .getByLabel('Предел приоритета, wei за gas', { exact: true })
    .fill('3')
  await reason.fill('Увеличение бюджета и комиссии')
  await button('Сохранить черновик').click()
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector(
        'input[value="9007199254740993123456"]',
      ) &&
      ![...globalThis.document.querySelectorAll('button')].find(
        (b) => b.textContent === 'Проверить политику',
      )?.disabled &&
      [...globalThis.document.querySelectorAll('dt')].some(
        (e) =>
          e.textContent === 'Ревизия' &&
          e.nextElementSibling?.textContent === '2',
      ),
  )
  await reason.fill('Проверить целочисленные лимиты')
  await button('Проверить политику').click()
  await page.getByText('Бюджет после активации, wei', { exact: true }).waitFor()
  assert.equal((await budget()).limits.totalBudgetWei, '1')
  await reason.fill('Активировать бюджет для счёта publisher')
  await button('Активировать версию 4').click()
  await page.getByText('Действует', { exact: true }).waitFor()
  const high = await budget()
  assert.equal(high.limits.totalBudgetWei, huge)
  assert.equal(
    await page.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
    true,
  )
  assert.equal(high.limits.maxFeePerGas, '21')
  assert.equal(high.limits.maxPriorityFeePerGas, '3')
  assert.equal(
    await provisionSender(owner, ctx, network.payer, '0', '1', network.fees),
    payerId,
  )
  await assert.rejects(
    provisionSender(owner, ctx, network.payer, '0', huge, network.fees),
    /SENDER_CONFIGURATION_MISMATCH/,
  )
  await assert.rejects(
    provisionSender(owner, ctx, network.payer, '0', '1', {
      ...network.fees,
      maxFeePerGas: 99n,
    }),
    /SENDER_CONFIGURATION_MISMATCH/,
  )
  const other = await provisionSender(
    owner,
    ctx,
    '0x' + '48'.repeat(20),
    '0',
    '100',
  )
  await assert.rejects(
    provisionSender(
      owner,
      ctx,
      '0x' + '48'.repeat(20),
      '0',
      '100',
      network.fees,
    ),
    /SENDER_CONFIGURATION_MISMATCH/,
  )
  const dispatch = new DispatchStore(
    db,
    ctx,
    manifest,
    (await store.activePolicy()).digest,
  )
  const selected = await dispatchTick(dispatch, lease, {
    ...network,
    requiredTransport: 'CALLDATA',
  })
  assert.equal(selected.state, 'PREPARED')
  const family = selected.familyId
  const controls = await runtimeChecks({
    page,
    base,
    dispatch,
    network,
    lease,
    dir,
  })
  await controls.prepared()
  await assert.rejects(
    dispatch.sign(lease, family, () =>
      assert.fail('Signed during dispatch pause'),
    ),
    /DISPATCH_PAUSED/,
  )
  await controls.change('resume', 'dispatch')
  const txHash = await dispatch.sign(lease, family, (digest) =>
    signer.sign({ hash: digest }),
  )
  const attempt = async () =>
    (
      await db.query(
        `SELECT t.id,t.revision,t.raw_transaction,t.max_fee,t.tip,b.decision
    FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id JOIN publisher.batches b ON b.id=f.batch_id WHERE f.id=$1`,
        [family],
      )
    ).rows[0]
  const signed = await attempt()
  await controls.signed()
  await assert.rejects(
    broadcast(db, ctx, lease, signed.id, 'runtime-fixture', () =>
      assert.fail('Broadcast during dispatch pause'),
    ),
    /DISPATCH_PAUSED/,
  )
  assert.deepEqual((await attempt()).raw_transaction, signed.raw_transaction)
  const resumedDispatch = await controls.change('resume', 'dispatch')
  assert.equal(resumedDispatch.intakePaused, true)
  assert.equal(resumedDispatch.dispatchPaused, false)
  assert.equal(signed.max_fee, '21')
  assert.equal(signed.tip, '3')
  assert.equal(signed.decision.totalBudgetWei, huge)
  const reserved = (await budget()).reservedWei
  assert(BigInt(reserved) > 0n)
  assert.equal(
    await broadcast(
      db,
      ctx,
      lease,
      signed.id,
      'fee-policy-fixture',
      async () => txHash,
    ),
    'SUBMITTED',
  )
  const revision = (await attempt()).revision
  await assert.rejects(
    prepareReplacement(
      db,
      ctx,
      lease,
      family,
      { id: signed.id, revision },
      { maxFeePerGas: 25n, maxPriorityFeePerGas: 4n, maxFeePerBlobGas: 0n },
      99999999n,
      99999999n,
    ),
    /FEE_CAP/,
  )
  assert.equal((await budget()).reservedWei, reserved)
  const limits = {
    ...high.limits,
    totalBudgetWei: '0',
    maxFeePerGas: '2',
    maxPriorityFeePerGas: '1',
  }
  for (const changes of [
    { ...limits, totalBudgetWei: '1e3' },
    { ...limits, totalBudgetWei: String(2n ** 256n) },
    { ...limits, maxPriorityFeePerGas: '3' },
    { ...limits, totalBudgetWei: 123 },
  ]) {
    const res = await submit('POST', '', {
      baseVersion: 4,
      expectedRevision: '4',
      changes: { money: changes },
    })
    assert.equal(res.statusCode, 400)
  }
  const low = await completed(
    await submit('POST', '', {
      baseVersion: 4,
      expectedRevision: '4',
      changes: { money: limits },
    }),
  )
  await completed(
    await submit('POST', '/' + low.version + '/validate', {
      expectedRevision: '1',
    }),
  )
  await page.goto(base + '/streams/policy?version=' + low.version)
  const budgetWarning = page.getByText(/Новый бюджет ниже суммы резервов/)
  await budgetWarning.waitFor()
  if (dir) {
    await budgetWarning.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await page.screenshot({ path: join(dir, 'budget-preview.png') })
  }
  await reason.fill('Снизить бюджет с уже подписанной транзакцией')
  await button('Активировать версию ' + low.version).click()
  await page.getByText('Действует', { exact: true }).waitFor()
  const lowered = await budget()
  assert.equal(lowered.reservedWei, reserved)
  assert.equal(lowered.finalizedWei, '0')
  assert.equal(lowered.overcommitted, true)
  assert.equal(lowered.remainingWei, '0')
  assert.deepEqual((await attempt()).raw_transaction, signed.raw_transaction)
  assert.equal(
    (
      await db.query(
        'SELECT total_wei FROM publisher.sender_budgets WHERE account_id=$1',
        [other],
      )
    ).rows[0].total_wei,
    '100',
  )
  await assert.rejects(
    prepareReplacement(
      db,
      ctx,
      lease,
      family,
      { id: signed.id, revision },
      { maxFeePerGas: 25n, maxPriorityFeePerGas: 4n, maxFeePerBlobGas: 0n },
      99999999n,
      99999999n,
    ),
    /BUDGET_EXHAUSTED|FEE_CAP/,
  )
  const unknown = await controls.unknown()
  const blockHash = '0x' + 'a2'.repeat(32)
  const rpc = async (method, params) => {
    if (method === 'eth_getBlockByNumber')
      return { number: '0x1', hash: blockHash, transactions: [txHash] }
    if (method === 'eth_getTransactionReceipt')
      return {
        transactionHash: txHash,
        blockHash,
        blockNumber: '0x1',
        from: network.payer,
        to: manifest.domain.verifyingContract,
        status: '0x1',
        gasUsed: '0x5208',
        effectiveGasPrice: '0x3',
      }
    if (method === 'eth_getTransactionCount') return '0x1'
    return network.rpc(method, params)
  }
  const endpoint = base + '/bff/v1/attempts/' + signed.id
  const detail = async () => (await page.request.get(endpoint)).json()
  const pendingAttempt = await detail()
  const session = await (
    await page.request.get(base + '/bff/v1/auth/session')
  ).json()
  const submitCheck = async (reason) => {
    const response = await page.request.post(endpoint + '/reconcile', {
      headers: {
        origin: base,
        'x-csrf-token': session.csrfToken,
        'idempotency-key': randomUUID(),
      },
      data: {
        appId: manifest.appId,
        reason,
        expectedRevision: pendingAttempt.revision,
      },
    })
    assert.equal(response.status(), 202)
    return response.json()
  }
  const failed = await submitCheck('Проверка недоступного источника')
  assert.equal(
    (
      await controls.tick({
        ...network,
        rpc: async () => {
          throw new Error('private source details')
        },
      })
    ).state,
    'ATTEMPT_CHECKED',
  )
  const failure = await (await page.request.get(base + failed.statusUrl)).json()
  assert.equal(failure.status, 'FAILED')
  assert.equal(failure.error, 'SOURCE_UNAVAILABLE')
  assert.equal((await detail()).state, 'UNKNOWN')
  const accepted = await submitCheck('Сверить финализированную квитанцию')
  await owner.query(`CREATE FUNCTION publisher.fail_reconcile_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'TEST_RECONCILE_ROLLBACK'; END $$;
    CREATE TRIGGER inject_reconcile_write BEFORE UPDATE ON publisher.attempt_reconciles FOR EACH ROW EXECUTE FUNCTION publisher.fail_reconcile_write()`)
  try {
    await assert.rejects(
      controls.tick({ ...network, rpc }),
      /TEST_RECONCILE_ROLLBACK/,
    )
    assert.equal((await detail()).receipt, null)
    assert.equal((await budget()).reservedWei, reserved)
    assert.equal((await budget()).finalizedWei, '0')
    assert.equal(
      (await (await page.request.get(base + accepted.statusUrl)).json()).status,
      'PENDING',
    )
  } finally {
    await owner.query(
      'DROP TRIGGER inject_reconcile_write ON publisher.attempt_reconciles; DROP FUNCTION publisher.fail_reconcile_write()',
    )
  }
  assert.equal(
    (await controls.tick({ ...network, rpc })).state,
    'ATTEMPT_CHECKED',
  )
  const finalCheck = await (
    await page.request.get(base + accepted.statusUrl)
  ).json()
  assert.equal(finalCheck.result.state, 'FINALIZED')
  const finalDetail = await detail()
  assert.equal(finalDetail.receipt.actualWei, '63000')
  assert.equal(finalDetail.lastOperationId, accepted.operationId)
  if (dir)
    await writeFile(
      join(dir, 'attempt-settlement.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_FIXED_RPC',
          failed: failure,
          finalCheck,
          finalDetail,
          receiptWriteRollbackChecked: true,
        },
        null,
        2,
      ) + '\n',
    )
  const settled = await budget()
  assert.equal(settled.finalizedWei, '63000')
  assert.equal(settled.reservedWei, '0')
  assert.equal(settled.overcommitted, true)
  const later = { ...next, sequence: '3', previousEventId: admitted.eventId }
  later.expectedEventId = hashEvent(manifest.domain, {
    ...later,
    producerEpoch: BigInt(later.producerEpoch),
    createdAtMs: BigInt(later.createdAtMs),
    sequence: 3n,
    payloadHash: hashPayload(Buffer.from(later.payload.slice(2), 'hex')),
  })
  later.signature = await signer.sign({ hash: later.expectedEventId })
  await assert.rejects(store.admit(later), { code: 'INTAKE_PAUSED' })
  await controls.end(settled, unknown)
  assert.equal((await store.admit(later)).policyVersion, low.version)
  const quote = async (method, params) => {
    if (method === 'eth_getTransactionCount') return '0x1'
    const value = await network.rpc(method, params)
    return method === 'eth_getBlockByNumber'
      ? { ...value, baseFeePerGas: '0x1' }
      : value
  }
  const denied = await dispatchTick(
    new DispatchStore(db, ctx, manifest, (await store.activePolicy()).digest),
    lease,
    { ...network, rpc: quote },
  )
  assert.equal(denied.state, 'BLOCKED')
  assert.equal(denied.calldata.reason, 'BUDGET_EXHAUSTED')
  assert.equal(denied.blob.reason, 'BUDGET_EXHAUSTED')
  assert.equal(
    (
      await db.query(
        'SELECT next_nonce FROM publisher.signer_accounts WHERE id=$1',
        [payerId],
      )
    ).rows[0].next_nonce,
    '1',
  )
  const restored = await provisionSender(
    owner,
    ctx,
    network.payer,
    '0',
    '1',
    network.fees,
  )
  assert.equal(restored, payerId)
  assert.deepEqual(await budget(), settled)
  if (dir)
    await writeFile(
      join(dir, 'sender-budget.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_CHROMIUM_FIXED_RPC',
          initial,
          activated: high,
          afterLowering: lowered,
          afterFinality: settled,
          family,
          txHash,
          signedBytesSha256: createHash('sha256')
            .update(signed.raw_transaction)
            .digest('hex'),
          feeAtReservation: signed.max_fee,
          tipAtReservation: signed.tip,
          otherPayerBudgetWei: '100',
          replacementAboveCap: 'FEE_CAP',
          nextEvent: later.expectedEventId,
          nextReservationDenied: denied.calldata.reason,
          reprovisionPreserved: true,
        },
        null,
        2,
      ) + '\n',
    )
}
