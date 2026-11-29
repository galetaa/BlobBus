import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function verifyDashboardContext({ api, cookie, csrf, publicOrigin, manifest }) {
  const headers = { cookie }, base = '/bff/v1/'
  const denied = await api.inject(base + 'deployment-context')
  assert.equal(denied.statusCode, 401)
  const response = await api.inject({ url: base + 'deployment-context', headers })
  assert.equal(response.statusCode, 200)
  const context = response.json()
  assert.equal(context.appId, manifest.appId)
  assert.equal(context.chainId, String(manifest.domain.chainId))
  assert.equal(context.registry, manifest.domain.verifyingContract)
  assert.equal(context.manifestSha256, manifest.digest)
  assert.equal(context.source, 'APPLICATION_MANIFEST')
  assert.equal(context.canonicalitySource, 'NOT_CONFIGURED')
  assert.equal(context.readerConfigured, false)
  assert.equal(context.publisherConfigured, false)
  assert.equal(context.rpcSourceId, null)
  assert.equal(context.requestId, response.headers['x-request-id'])
  assert(Number.isFinite(Date.parse(context.observedAt)))
  assert.equal((await api.inject({ url: base + 'deployment-context?rpcUrl=SECRET_CANARY', headers })).statusCode, 400)

  const invalid = await api.inject({ method: 'POST', url: base + 'auth/password',
    headers: { ...headers, origin: publicOrigin, 'x-csrf-token': csrf },
    payload: { currentPassword: 'SECRET_CANARY', arbitrary: 'postgres://SECRET_CANARY' } })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.json().error.code, 'INVALID_REQUEST')
  assert(invalid.json().error.details.fieldErrors.some(v => v.field === 'newPassword'))
  assert(!invalid.body.includes('SECRET_CANARY'))

  assert.equal((await api.inject(base + 'benchmark-network/capabilities')).statusCode, 401)
  const capabilities = await api.inject({ url: base + 'benchmark-network/capabilities', headers })
  assert.equal(capabilities.statusCode, 200)
  assert.deepEqual(capabilities.json().items.map(v => [v.source, v.state]), [['LOCAL_EL_CL', 'DISABLED'], ['TESTNET', 'DISABLED']])
  assert(capabilities.json().items.every(v => v.reasonCodes.includes('NETWORK_NOT_CONFIGURED')))
  const runs = await api.inject({ url: base + 'benchmark-network/runs', headers })
  assert.equal(runs.statusCode, 200)
  assert.deepEqual(runs.json().items, [])
  const selection = { configId: 'local', workloadId: 'signed', source: 'LOCAL_EL_CL', preset: 'blobbus_v1', budgetLimitWei: '1', allowSpend: true }
  const noCsrf = await api.inject({ method: 'POST', url: base + 'benchmark-network/preflight', headers: { ...headers, origin: publicOrigin }, payload: selection })
  assert.equal(noCsrf.statusCode, 403)
  // This account can run simulations, but lacks the production scheduler scopes.
  const noRuntimeScope = await api.inject({ method: 'POST', url: base + 'benchmark-network/preflight',
    headers: { ...headers, origin: publicOrigin, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }, payload: selection })
  assert.equal(noRuntimeScope.statusCode, 403)
  assert.equal(noRuntimeScope.json().error.code, 'SCOPE_DENIED')
}
