import { reviewStatus } from './benchmark-reviews.js'
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { reason } from '@blobbus/config/job-drafts'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'

const command = z.strictObject({
  format: z.literal('research-bundle'),
  reason,
  includePayload: z.boolean().default(false),
})
const empty = z.strictObject({})
const columns =
  'id,actor_id,run_id,status,artifact_id,created_at,started_at,finished_at,includes_payload'
type User = Awaited<ReturnType<DashboardAuth['session']>>
type OperationRow = {
  id: string
  actor_id: string
  run_id: string
  status: string
  artifact_id: string | null
  created_at: Date
  started_at: Date | null
  finished_at: Date | null
}
function view(row: OperationRow, requestId: string) {
  return {
    operationId: row.id,
    statusUrl: '/v1/control/operations/' + row.id,
    status: row.status,
    action: 'BENCHMARK_EXPORT',
    actorId: row.actor_id,
    target: { runId: row.run_id },
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
    result: row.artifact_id ? { artifactId: row.artifact_id } : null,
    error: row.status === 'FAILED' ? { code: 'BENCHMARK_EXPORT_FAILED' } : null,
    requestId,
  }
}
export function exportRoutes(
  api: FastifyInstance,
  auth: DashboardAuth,
  token: (r: FastifyRequest) => string | undefined,
  args: Buffer[],
  authorize: (u: User) => void,
  wake: () => void,
) {
  for (const prefix of ['/v1/control', '/bff/v1']) {
    api.post(prefix + '/benchmark-runs/:runId/exports', async (r, reply) => {
      const result = await auth.asSession(
        token(r),
        async (c, user) => {
          authorize(user)
          if (!['owner', 'operator', 'benchmark_runner'].includes(user.role))
            throw new AuthError(403, 'SCOPE_DENIED')
          empty.parse(r.query)
          const { runId } = z.strictObject({ runId: z.uuid() }).parse(r.params)
          const key = z.uuid().parse(r.headers['idempotency-key'])
          const body = command.parse(r.body)
          if (body.includePayload && !user.scopes.includes('payload:read'))
            throw new AuthError(403, 'SCOPE_DENIED')
          const source = (
            await c.query(
              'SELECT result FROM control.benchmark_export_sources WHERE app_id=$1 AND stand_digest=$2 AND id=$3',
              [...args, runId],
            )
          ).rows[0]
          if (!source) throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
          if (!source.result)
            throw new AuthError(409, 'BENCHMARK_EXPORT_UNAVAILABLE')
          const digest = createHash('sha256')
            .update(
              JSON.stringify([
                runId,
                body.format,
                body.reason,
                body.includePayload,
              ]),
            )
            .digest()
          const values = [
            user.userId,
            key,
            runId,
            digest,
            body.includePayload,
            body.reason,
          ]
          const insert = await c.query(
            `INSERT INTO control.benchmark_exports(actor_id,idempotency_key,run_id,request_digest,includes_payload,reason) VALUES($1,$2,$3,$4,$5,$6)
          ON CONFLICT(actor_id,idempotency_key) DO NOTHING RETURNING ${columns}`,
            values,
          )
          if (insert.rowCount) return view(insert.rows[0], r.id)
          const row = (
            await c.query(
              `SELECT ${columns},request_digest FROM control.benchmark_exports WHERE actor_id=$1 AND idempotency_key=$2`,
              [user.userId, key],
            )
          ).rows[0]
          if (!row.request_digest.equals(digest))
            throw new AuthError(409, 'IDEMPOTENCY_KEY_REUSED')
          return view(row, r.id)
        },
        typeof r.headers['x-csrf-token'] === 'string'
          ? r.headers['x-csrf-token']
          : '',
      )
      wake()
      return reply
        .code(['PENDING', 'RUNNING'].includes(result.status) ? 202 : 200)
        .header('Location', result.statusUrl)
        .send(result)
    })
    api.get(prefix + '/operations/:id', async (r) =>
      auth.asSession(token(r), async (c, user) => {
        authorize(user)
        empty.parse(r.query)
        const { id } = z.strictObject({ id: z.uuid() }).parse(r.params)
        const row = (
          await c.query(
            `SELECT e.* FROM control.benchmark_exports e JOIN control.benchmark_export_sources r ON r.id=e.run_id
       WHERE r.app_id=$1 AND r.stand_digest=$2 AND e.id=$3 AND (e.actor_id=$4 OR $5) AND (NOT e.includes_payload OR $6)`,
            [
              ...args,
              id,
              user.userId,
              user.scopes.includes('operations:read'),
              user.scopes.includes('payload:read'),
            ],
          )
        ).rows[0]
        if (!row) return reviewStatus(c, args, id, user, r.id)
        return view(row, r.id)
      }),
    )
  }
}
