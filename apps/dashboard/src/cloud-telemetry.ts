import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import { observeCloudTransactions } from '@blobbus/db/cloud'
import type { MetricsRegistry } from '@blobbus/observability/metrics'

function operation(method: string, route: string | undefined) {
  const verb = method === 'HEAD' ? 'GET' : method
  if (route === '/bff/v1/cloud-health' && verb === 'GET') return 'health'
  if (route === '/bff/v1/workspaces' && verb === 'GET') return 'workspaces'
  if (route === '/bff/v1/cloud-operations/:id' && verb === 'GET') return 'operation_read'
  if (route === '/bff/v1/workspaces/:workspaceId/memberships' && verb === 'POST') return 'membership_write'
  if (route === '/bff/v1/workspaces/:workspaceId/profile') return verb === 'GET' ? 'profile_read' : 'profile_write'
  for (const kind of ['views', 'notes'] as const)
    if (route === '/bff/v1/workspaces/:workspaceId/' + kind || route === '/bff/v1/workspaces/:workspaceId/' + kind + '/:id')
      return verb === 'GET' ? kind + '_read' : kind + '_write'
  return undefined
}

export function instrumentCloudMetrics(
  api: FastifyInstance,
  registry: MetricsRegistry,
  runtime?: Pool,
  provision?: Pool,
) {
  const starts = new WeakMap<FastifyRequest, number>()
  api.addHook('onRequest', (request, _reply, done) => {
    starts.set(request, performance.now())
    done()
  })
  api.addHook('onResponse', async (request, reply) => {
    const category = operation(request.method, request.routeOptions.url)
    const started = starts.get(request)
    if (!category || started === undefined) return
    const status = reply.statusCode
    const state = status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : '2xx'
    registry.increment('cloud_requests_total', { operation: category, state })
    registry.observe('cloud_request_duration_seconds', Math.max(0, performance.now() - started) / 1000, { operation: category })
    if (status >= 400) registry.increment('cloud_errors_total', { operation: category, state })
    if (status === 409) registry.increment('cloud_conflicts_total', { operation: category })
  })
  for (const [pool_role, pool] of [['runtime', runtime], ['provision', provision]] as const) {
    if (!pool) continue
    const detach = observeCloudTransactions(pool, {
      acquired(seconds, succeeded) {
        registry.observe('cloud_pool_acquire_duration_seconds', seconds, { pool_role })
        registry.set('cloud_pool_waiting', pool.waitingCount, { pool_role })
        if (!succeeded) registry.increment('cloud_pool_acquire_failures_total', { pool_role })
      },
      committed() {
        // inTransaction invokes this only after COMMIT was acknowledged. An
        // unknown commit or rollback must leave the previous timestamp intact.
        registry.set('cloud_last_successful_commit_timestamp_seconds', Date.now() / 1000, { pool_role })
        registry.set('cloud_pool_waiting', pool.waitingCount, { pool_role })
      },
    })
    api.addHook('onClose', async () => detach())
  }
  return {
    provisioningFailed(status: number) {
      try {
        registry.increment('cloud_provisioning_failures_total', { state: status >= 500 ? '5xx' : '4xx' })
      } catch { /* Observability must not replace the original provisioning error. */ }
    },
  }
}
