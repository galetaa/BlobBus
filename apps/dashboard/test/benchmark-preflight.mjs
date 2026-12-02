import assert from 'node:assert/strict'
import { join } from 'node:path'
import { reviewStorage } from '../dist/benchmark-storage.js'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const cli = fileURLToPath(
  new URL('../../benchmark-runner/dist/cli.js', import.meta.url),
)
export async function verifyPreflight({ api, cookie, csrf, publicOrigin }) {
  const get = (url) => api.inject({ url, headers: { cookie } })
  const post = (body, key = randomUUID(), headers = {}) =>
    api.inject({
      method: 'POST',
      url: '/v1/control/benchmark-runs',
      headers: {
        cookie,
        origin: publicOrigin,
        'x-csrf-token': csrf,
        'idempotency-key': key,
        ...headers,
      },
      payload: body,
    })
  const catalog = (await get('/v1/control/benchmark-profiles')).json()
  assert.equal(catalog.profiles.length, 25)
  assert.deepEqual(catalog.seeds.smoke, ['1'])
  assert.equal(catalog.policies.length, 8)
  const body = {
    profileId: 'W1-01',
    seed: '1',
    content: 'pseudorandom',
    fee: 'medium',
    preset: 'paired',
    budgetLimitWei: catalog.maxBudgetWei,
    dryRun: true,
    reason: 'Проверка контрольного прогона',
  }
  assert.equal(
    (await post(body, randomUUID(), { 'x-csrf-token': '' })).statusCode,
    403,
  )
  assert.equal(
    (await post({ ...body, rpc: 'http://example.invalid' })).statusCode,
    400,
  )
  assert.equal((await post({ ...body, seed: 1 })).statusCode, 400)
  for (const patch of [
    { budgetLimitWei: String(BigInt(catalog.maxBudgetWei) + 1n) },
    { preset: 'training-grid' },
    { seed: '0' },
    { profileId: 'W1-unknown' },
  ])
    assert.equal((await post({ ...body, ...patch })).statusCode, 422)
  const impossible = await reviewStorage(
    join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'large-storage-check'),
    1n << 100n,
  )
  assert.equal(impossible.state, 'INSUFFICIENT')
  const unusable = await reviewStorage(
    join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'postgres.log', 'runs'),
    1n,
  )
  assert.deepEqual(unusable, { state: 'UNAVAILABLE', availableBytes: null })
  const results = []
  for (const budgetLimitWei of [catalog.maxBudgetWei, '0']) {
    const key = randomUUID(),
      input = { ...body, budgetLimitWei }
    const accepted = await post(input, key)
    assert.equal(accepted.statusCode, 202, accepted.body)
    const { operationId, statusUrl } = accepted.json()
    assert.equal(accepted.headers.location, statusUrl)
    assert.equal((await post(input, key)).json().operationId, operationId)
    assert.equal((await post({ ...input, fee: 'high' }, key)).statusCode, 409)
    const computed = JSON.parse(
      (
        await promisify(execFile)(process.execPath, [
          cli,
          'dry-run',
          'core',
          'W1-01',
          '1',
          'pseudorandom',
          'medium',
          'paired',
          '--budget-wei',
          budgetLimitWei,
        ])
      ).stdout,
    )
    let current
    for (let i = 0; i < 150; i++) {
      current = (await get(statusUrl)).json()
      if (!['PENDING', 'RUNNING'].includes(current.status)) break
      await delay(100)
    }
    assert.equal(current.status, 'SUCCEEDED', JSON.stringify(current))
    assert.equal(current.result.storage.state, 'AVAILABLE')
    assert.ok(
      BigInt(current.result.storage.availableBytes) >=
        BigInt(computed.minimumOutputBytes),
    )
    const path = '/v1/control/benchmark-reviews/' + current.result.reviewId
    const result = await get(path)
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json(), computed)
    assert.equal(result.json().startAllowed, budgetLimitWei !== '0')
    assert.equal(result.json().workload.offered, 193)
    if (budgetLimitWei === '0')
      assert.equal(
        result.json().firstSingletonQuote.blob.reason,
        'BUDGET_EXHAUSTED',
      )
    assert.equal((await post(input, key)).statusCode, 200)
    results.push({ reviewId: operationId, statusUrl, path })
  }
  return { body, ...results[0], denied: results[1] }
}
