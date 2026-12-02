import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'
import { benchmarkDirectory } from './benchmark-storage.js'
import { NetworkBenchmarkRunner, NetworkBenchmarkError, networkSelection, networkStart, type NetworkActor } from './benchmark-network.js'

const empty = z.strictObject({})
const runId = (r: FastifyRequest) => z.strictObject({ runId: z.uuid() }).parse(r.params).runId
const key = (r: FastifyRequest) => z.uuid().parse(r.headers['idempotency-key'])

export function networkBenchmarkRoutes(api: FastifyInstance, auth: DashboardAuth, token: (r: FastifyRequest) => string | undefined) {
  const configPath = process.env.BB_BENCHMARK_NETWORK_CONFIG_FILE
  const runner = new NetworkBenchmarkRunner({
    manifest: auth.manifest,
    directory: join(benchmarkDirectory(auth.manifest.digest), 'network'),
    ...(configPath ? { configPath } : {}),
  })
  api.addHook('onClose', () => runner.close())
  async function actor(r: FastifyRequest, mutate = false): Promise<NetworkActor> {
    const session = token(r)
    const user = await auth.session(session, mutate
      ? (typeof r.headers['x-csrf-token'] === 'string' ? r.headers['x-csrf-token'] : '')
      : undefined, mutate)
    if (!session || !user.appIds.includes(auth.manifest.appId) || !user.scopes.includes('benchmarks:read'))
      throw new AuthError(403, 'SCOPE_DENIED')
    // Network execution uses the production publisher's existing policy and
    // runtime controls. A simulation role does not acquire those privileges.
    if (mutate && (!['owner', 'operator'].includes(user.role) ||
      !user.scopes.includes('config:read') || !user.scopes.includes('scheduler:operate')))
      throw new AuthError(403, 'SCOPE_DENIED')
    return { userId: user.userId, session,
      canManageOtherRuns: ['owner', 'operator', 'viewer'].includes(user.role) && user.scopes.includes('operations:read') }
  }
  async function safe<T>(action: () => T | Promise<T>) {
    try { return await action() }
    catch (error) {
      if (error instanceof NetworkBenchmarkError) throw new AuthError(error.status, error.code)
      throw error
    }
  }
  const base = '/bff/v1/benchmark-network'
  api.get(base + '/capabilities', async r => {
    empty.parse(r.query)
    await actor(r)
    return { items: runner.capabilities(), requestId: r.id }
  })
  api.post(base + '/preflight', async r => {
    empty.parse(r.query)
    const identity = await actor(r, true)
    return { ...await safe(() => runner.preflight(networkSelection.parse(r.body), identity)), requestId: r.id }
  })
  api.post(base + '/runs', async (r, reply) => {
    empty.parse(r.query)
    const identity = await actor(r, true)
    const view = await safe(() => runner.start(networkStart.parse(r.body), key(r), identity))
    return reply.code(['PREPARING', 'RUNNING', 'STOPPING'].includes(view.lifecycle) ? 202 : 200)
      .header('Location', base + '/runs/' + view.runId).send({ ...view, requestId: r.id })
  })
  api.get(base + '/runs', async r => {
    empty.parse(r.query)
    const identity = await actor(r)
    return { items: await safe(() => runner.list(identity)), requestId: r.id }
  })
  api.get(base + '/runs/:runId', async r => {
    empty.parse(r.query)
    const identity = await actor(r)
    return { ...await safe(() => runner.get(runId(r), identity)), requestId: r.id }
  })
  api.post(base + '/runs/:runId/stop', async r => {
    empty.parse(r.query)
    const identity = await actor(r, true)
    const { reason } = z.strictObject({ reason: z.string().trim().min(1).max(500) }).parse(r.body)
    return { ...await safe(() => runner.stop(runId(r), key(r), reason, identity)), requestId: r.id }
  })
  api.post(base + '/runs/:runId/resume', async r => {
    empty.parse(r.query)
    empty.parse(r.body)
    const identity = await actor(r, true)
    return { ...await safe(() => runner.resume(runId(r), key(r), identity)), requestId: r.id }
  })
  api.get(base + '/runs/:runId/export', async (r, reply) => {
    empty.parse(r.query)
    const identity = await actor(r)
    const result = await safe(() => runner.get(runId(r), identity))
    const history = await safe(() => runner.resultHistory(result.runId, identity))
    const bytes = Buffer.from(JSON.stringify({ format: 'blobbus-network-result-v1', result, history }, null, 2) + '\n')
    return reply.type('application/json')
      .header('Content-Disposition', 'attachment; filename="network-' + result.runId + '.json"')
      .header('Content-Digest', 'sha-256=:' + createHash('sha256').update(bytes).digest('base64') + ':')
      .send(bytes)
  })
}
