import type { MetricsRegistry } from '@blobbus/observability/metrics'
import { z } from 'zod'
import { binary } from './draft-types.js'
import type { ProducerStore } from './store.js'

const counts = z.strictObject({
  drafts: z.number().int().nonnegative(),
  published: z.number().int().nonnegative(),
})

/** Count committed rows for the configured application, independently of UI scope. */
export function collectDraftMetrics(store: ProducerStore, registry: MetricsRegistry) {
  if (store.db.isTransaction) throw new Error('DRAFT_METRICS_UNCOMMITTED')
  const value = counts.parse(store.db.prepare(`
    SELECT coalesce(sum(CASE WHEN state='DRAFT' THEN 1 ELSE 0 END),0) AS drafts,
      coalesce(sum(CASE WHEN state='PUBLISHED' THEN 1 ELSE 0 END),0) AS published
    FROM job_drafts WHERE app_id=?
  `).get(binary(store.manifest.appId)))
  registry.set('job_drafts', value.drafts, { state: 'DRAFT' })
  registry.set('job_drafts', value.published, { state: 'PUBLISHED' })
}

/** Completed failed HTTP commands, not durable audit rows or business outcomes. */
export function observeDraftCommandFailure(
  registry: MetricsRegistry,
  method: string,
  route: string | undefined,
  status: number,
) {
  if (status < 400) return
  const operation =
    method === 'POST' && route === '/v1/job-drafts' ? 'create' :
    method === 'PATCH' && route === '/v1/job-drafts/:id' ? 'update' :
    method === 'DELETE' && route === '/v1/job-drafts/:id' ? 'delete' :
    method === 'POST' && route === '/v1/job-drafts/:id/publish' ? 'publish' : undefined
  if (!operation) return
  const reason = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'DENIED' :
    status === 409 ? 'CONFLICT' : status === 429 ? 'LIMITED' :
    status >= 500 ? 'UNAVAILABLE' : 'INVALID'
  registry.increment('job_draft_command_failures_total', {
    operation,
    reason_code: reason,
  })
}
