import { readAnalysis } from './benchmark-analysis.js'
import {
  executionRoutes,
  executionView,
  executionRowSql,
  executionFile,
} from './benchmark-executions.js'
import { reviewRoutes } from './benchmark-reviews.js'
import {
  bundleViews,
  downloadBundle,
  exportWorker,
} from './benchmark-bundles.js'
import { exportRoutes } from './benchmark-export-routes.js'
import { isDeepStrictEqual } from 'node:util'
import { parseExactJson } from '@blobbus/config'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  benchmarkArtifact,
  benchmarkReport,
  benchmarkRow,
  listedBenchmark,
} from '@blobbus/config/benchmark-view'
import { fields } from '@blobbus/config/job-drafts'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'
import { metadataPage } from './owner-page.js'
import { importReferenceRuns } from './benchmark-import.js'

const empty = z.strictObject({})
const listQuery = z.strictObject({
  appId: fields.shape.appId.optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
})
const rowSql = `summary || jsonb_build_object('runId',id,'appId','0x'||encode(app_id,'hex'),
 'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))`
const ids = z.strictObject({ runId: z.uuid() })
// A stored download must still contain only fields allowed by the report schema.
function readReport(bytes: Buffer, resultSha: string) {
  try {
    const raw = parseExactJson(bytes, 131072)
    const report = benchmarkReport.parse(raw)
    if (report.resultSha256 === resultSha && isDeepStrictEqual(raw, report))
      return report
  } catch {
    /* Return the same safe error for malformed and unrecognized artifacts. */
  }
  throw new AuthError(503, 'BENCHMARK_REPORT_INVALID')
}
export function benchmarkRoutes(
  api: FastifyInstance,
  auth: DashboardAuth,
  token: (r: FastifyRequest) => string | undefined,
) {
  const appId = auth.manifest.appId,
    stand = auth.manifest.digest
  const args = [Buffer.from(appId.slice(2), 'hex'), Buffer.from(stand, 'hex')]
  function authorize(
    user: { appIds: string[]; scopes: string[] },
    requested: string = appId,
  ) {
    if (
      requested !== appId ||
      !user.appIds.includes(appId) ||
      !user.scopes.includes('benchmarks:read')
    )
      throw new AuthError(403, 'SCOPE_DENIED')
  }
  const executions = executionRoutes(api, auth, token, args, authorize)
  reviewRoutes(api, auth, token, args, authorize, executions)
  exportRoutes(
    api,
    auth,
    token,
    args,
    authorize,
    exportWorker(api, auth.pool, args),
  )
  api.post('/bff/v1/benchmark-runs/reference-imports', async (r) => {
    empty.parse(r.query)
    empty.parse(r.body)
    const key = z.uuid().parse(r.headers['idempotency-key'])
    return importReferenceRuns(
      auth,
      token(r),
      typeof r.headers['x-csrf-token'] === 'string'
        ? r.headers['x-csrf-token']
        : '',
      key,
    )
  })
  for (const path of ['/bff/v1/benchmark-runs', '/v1/control/benchmark-runs']) {
    api.get(path, async (r) =>
      auth.asSession(token(r), async (c, user) => {
        const { appId: filter, ...page } = listQuery.parse(r.query)
        authorize(user, filter)
        return metadataPage(
          c,
          user,
          (v) => auth.signPage(v),
          'benchmark-runs',
          `INSERT INTO control.user_snapshot_rows SELECT $1,row_number() OVER(ORDER BY created_at DESC,id DESC),metadata
     FROM (SELECT id,created_at,${rowSql} metadata FROM control.benchmark_runs WHERE app_id=$2 AND stand_digest=$3 UNION ALL SELECT e.id,e.created_at,${executionRowSql} metadata FROM control.benchmark_executions e JOIN control.benchmark_reviews r ON r.id=e.review_id WHERE e.app_id=$2 AND e.stand_digest=$3 ORDER BY created_at DESC,id DESC LIMIT 100001) authorized`,
          args,
          (v) => listedBenchmark.parse(v),
          page,
          appId + '/' + stand,
        )
      }),
    )
    async function detail(r: FastifyRequest) {
      return auth.asSession(token(r), async (c, user) => {
        authorize(user)
        empty.parse(r.query)
        const { runId } = ids.parse(r.params)
        const { rows } = await c.query(
          `SELECT ${rowSql} metadata,artifact_id,report,encode(artifact_digest,'hex') sha,encode(result_digest,'hex') source_sha FROM control.benchmark_runs WHERE app_id=$1 AND stand_digest=$2 AND id=$3`,
          [...args, runId],
        )
        const row = rows[0]
        if (!row) return executionView(c, args, runId, user)
        const run = benchmarkRow.parse(row.metadata)
        const artifact = benchmarkArtifact.parse({
          id: row.artifact_id,
          kind: 'SIMULATION_SUMMARY',
          sha256: row.sha,
          byteLength: String(row.report.length),
          mediaType: 'application/json',
          requiresPayloadScope: false,
          createdAt: run.createdAt,
          downloadUrl:
            '/v1/control/benchmark-runs/' +
            runId +
            '/artifacts/' +
            row.artifact_id +
            '/download',
        })
        return {
          run,
          report: readReport(row.report, row.source_sha),
          artifacts: [
            artifact,
            ...(await bundleViews(
              c,
              runId,
              user.scopes.includes('payload:read'),
            )),
          ],
        }
      })
    }
    api.get(path + '/:runId/analysis', (r) =>
      auth.asSession(token(r), async (c, user) => {
        authorize(user)
        empty.parse(r.query)
        const { runId } = ids.parse(r.params)
        return readAnalysis(c, args, runId)
      }),
    )
    api.get(path + '/:runId', detail)
    api.get(
      path + '/:runId/artifacts',
      async (r) => (await detail(r)).artifacts,
    )
    api.get(
      path + '/:runId/artifacts/:artifactId/download',
      async (r, reply) => {
        const file = await auth.asSession(token(r), async (c, user) => {
          authorize(user)
          empty.parse(r.query)
          const { runId, artifactId } = ids
            .extend({ artifactId: z.uuid() })
            .parse(r.params)
          const { rows } = await c.query(
            `SELECT report,encode(artifact_digest,'hex') sha,encode(result_digest,'hex') source_sha FROM control.benchmark_runs WHERE app_id=$1 AND stand_digest=$2 AND id=$3 AND artifact_id=$4`,
            [...args, runId, artifactId],
          )
          if (!rows.length)
            return (
              (await executionFile(c, args, runId, artifactId)) ??
              downloadBundle(c, auth.pool, args, runId, artifactId, user)
            )
          readReport(rows[0].report, rows[0].source_sha)
          return {
            body: rows[0].report as Buffer,
            size: rows[0].report.length as number,
            sha: rows[0].sha as string,
            id: artifactId,
            extension: 'json',
            mediaType: 'application/json',
          }
        })
        return reply
          .type(file.mediaType)
          .header(
            'Content-Disposition',
            'attachment; filename="benchmark-' +
              file.id +
              '.' +
              file.extension +
              '"',
          )
          .header('Content-Length', file.size)
          .header(
            'Content-Digest',
            'sha-256=:' + Buffer.from(file.sha, 'hex').toString('base64') + ':',
          )
          .send(file.body)
      },
    )
  }
}
