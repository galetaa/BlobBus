import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { reason } from '@blobbus/config/job-drafts'
import {
  executionDetail,
  reviewSelection,
} from '@blobbus/config/benchmark-review'
import {
  benchmarkArtifact,
  executionOutcome,
  fingerprint,
} from '@blobbus/config/benchmark-view'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'
import { bundleViews } from './benchmark-bundles.js'
import { checkedReport } from './benchmark-checked-review.js'
import { executionWorker } from './benchmark-execution-worker.js'
import { benchmarkDirectory, reviewStorage } from './benchmark-storage.js'

const start = reviewSelection.extend({
  dryRun: z.literal(false),
  reviewId: z.uuid(),
  reviewSha256: fingerprint,
  rerunOf: z.uuid().optional(),
  reason,
})
type User = Awaited<ReturnType<DashboardAuth['session']>>
type DbOperation = {
  id: string
  run_id: string
  actor_id: string
  action: string
  lifecycle: string
  created_at: Date
  started_at: Date | null
  finished_at: Date | null
  error_code: string | null
}
const sql = `SELECT k.id,k.run_id,k.action,k.actor_id,k.request_digest,k.created_at,e.started_at,e.finished_at,e.lifecycle,e.error_code FROM control.benchmark_run_commands k JOIN control.benchmark_executions e ON e.id=k.run_id`
function view(row: DbOperation, requestId: string) {
  const isStart = row.action === 'BENCHMARK_START'
  const ok = isStart
    ? !!row.started_at || ['STOPPED', 'COMPLETED'].includes(row.lifecycle)
    : !!row.finished_at && row.lifecycle !== 'FAILED'
  const status = ok
    ? 'SUCCEEDED'
    : row.lifecycle === 'FAILED'
      ? 'FAILED'
      : isStart
        ? 'PENDING'
        : 'RUNNING'
  return {
    operationId: row.id,
    runId: row.run_id,
    actorId: row.actor_id,
    action: row.action,
    target: { runId: row.run_id },
    status,
    statusUrl: '/v1/control/operations/' + row.id,
    createdAt: row.created_at.toISOString(),
    startedAt: isStart ? row.started_at : row.created_at,
    finishedAt: isStart && ok ? row.started_at : row.finished_at,
    result: ok
      ? {
          runId: row.run_id,
          ...(!isStart && {
            outcome:
              row.lifecycle === 'STOPPED' ? 'STOPPED' : 'COMPLETION_CLAIMED',
          }),
        }
      : null,
    error: status === 'FAILED' ? { code: row.error_code } : null,
    requestId,
  }
}
export async function executionOperation(
  c: PoolClient,
  args: Buffer[],
  id: string,
  u: User,
  requestId: string,
) {
  const row = (
    await c.query(
      sql +
        ' WHERE e.app_id=$1 AND e.stand_digest=$2 AND k.id=$3 AND (k.actor_id=$4 OR $5)',
      [...args, id, u.userId, u.scopes.includes('operations:read')],
    )
  ).rows[0]
  if (!row) throw new AuthError(404, 'OPERATION_NOT_FOUND')
  return view(row, requestId)
}
export const executionRowSql = `jsonb_build_object('kind','EXECUTION','runId',e.id,'appId','0x'||encode(e.app_id,'hex'),'createdAt',to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
'scenario',r.selection->'profileId','seed',r.selection->'seed','fee',r.selection->'fee','content',r.selection->'content','environment','LOCAL_SIMULATION','source','SIMULATED_EXOGENOUS',
'horizonMs',(convert_from(r.report,'UTF8')::jsonb)#>'{manifest,horizonMs}','lifecycle',e.lifecycle,'completeness',e.outcome->'completeness','offered',coalesce(e.outcome->'offered',e.progress->'offered'))`
export async function executionView(
  c: PoolClient,
  args: Buffer[],
  id: string,
  user: User,
) {
  const b = (
    await c.query(
      `SELECT ${executionRowSql} metadata,e.actor_id,r.selection,e.started_at,e.finished_at,e.review_id,e.rerun_of,e.progress,e.outcome,coalesce(e.error_code,e.observation_error) error_code,e.artifact_id,encode(e.report_digest,'hex') artifact_sha,octet_length(e.report) size,r.report FROM control.benchmark_executions e JOIN control.benchmark_reviews r ON r.id=e.review_id WHERE e.app_id=$1 AND e.stand_digest=$2 AND e.id=$3`,
      [...args, id],
    )
  ).rows[0]
  if (!b) throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
  const review = checkedReport(b.report)
  const detail = executionDetail.parse({
    kind: 'EXECUTION',
    selection: reviewSelection.strip().parse(b.selection),
    canRerun: b.actor_id === user.userId && user.role !== 'viewer',
    run: b.metadata,
    review,
    reviewId: b.review_id,
    startedAt: b.started_at?.toISOString() ?? null,
    finishedAt: b.finished_at?.toISOString() ?? null,
    rerunOf: b.rerun_of,
    progress: b.progress,
    outcome: b.outcome,
    error: b.error_code,
    artifacts: b.outcome
      ? [
          benchmarkArtifact.parse({
            id: b.artifact_id,
            kind: 'SIMULATION_RESULT',
            mediaType: 'application/json',
            byteLength: String(b.size),
            sha256: b.artifact_sha,
            requiresPayloadScope: false,
            createdAt: b.finished_at.toISOString(),
            downloadUrl:
              '/v1/control/benchmark-runs/' +
              id +
              '/artifacts/' +
              b.artifact_id +
              '/download',
          }),
          ...(await bundleViews(c, id, user.scopes.includes('payload:read'))),
        ]
      : [],
  })
  return { ...detail, review }
}

export async function executionFile(
  c: PoolClient,
  args: Buffer[],
  id: string,
  artifact: string,
) {
  const b = (
    await c.query(
      "SELECT report,encode(report_digest,'hex') sha FROM control.benchmark_executions WHERE app_id=$1 AND stand_digest=$2 AND id=$3 AND artifact_id=$4 AND report IS NOT NULL",
      [...args, id, artifact],
    )
  ).rows[0]
  if (!b) return null
  const raw = JSON.parse(b.report.toString())
  if (
    !isDeepStrictEqual(raw, executionOutcome.parse(raw)) ||
    createHash('sha256').update(b.report).digest('hex') !== b.sha
  )
    throw new AuthError(503, 'BENCHMARK_REPORT_INVALID')
  return {
    body: b.report as Buffer,
    size: b.report.length as number,
    sha: b.sha as string,
    id: artifact,
    extension: 'json',
    mediaType: 'application/json',
  }
}
export function executionRoutes(
  api: FastifyInstance,
  auth: DashboardAuth,
  token: (r: FastifyRequest) => string | undefined,
  args: Buffer[],
  authorize: (u: User) => void,
) {
  const wake = executionWorker(api, auth.pool, args)
  async function perform(
    c: PoolClient,
    u: User,
    r: FastifyRequest,
    target?: string,
  ) {
    const key = z.uuid().parse(r.headers['idempotency-key'])
    const startCommand = target ? undefined : start.parse(r.body)
    const body = startCommand ?? z.strictObject({ reason }).parse(r.body)
    const action = target ? 'BENCHMARK_STOP' : 'BENCHMARK_START'
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          auth.manifest.digest,
          auth.manifest.appId,
          target ?? null,
          body,
        ]),
      )
      .digest()
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      u.userId + '/' + action + '/' + key,
    ])
    const old = (
      await c.query(
        sql + ' WHERE k.actor_id=$1 AND k.action=$2 AND k.idempotency_key=$3',
        [u.userId, action, key],
      )
    ).rows[0]
    if (old) {
      if (!old.request_digest.equals(hash))
        throw new AuthError(409, 'IDEMPOTENCY_KEY_REUSED')
      return view(old, r.id)
    }
    let id = target
    if (startCommand) {
      const body = startCommand
      const review = (
        await c.query(
          `SELECT report,selection FROM control.benchmark_reviews WHERE app_id=$1 AND stand_digest=$2 AND id=$3 AND actor_id=$4 AND status='SUCCEEDED'`,
          [...args, body.reviewId, u.userId],
        )
      ).rows[0]
      if (!review) throw new AuthError(404, 'BENCHMARK_REVIEW_UNAVAILABLE')
      const report = checkedReport(review.report)
      if (
        report.reviewSha256 !== body.reviewSha256 ||
        !isDeepStrictEqual(
          reviewSelection.strip().parse(body),
          reviewSelection.strip().parse(review.selection),
        )
      )
        throw new AuthError(409, 'STALE_DRY_RUN')
      if (!report.startAllowed) throw new AuthError(422, 'DRY_RUN_INFEASIBLE')
      const storage = await reviewStorage(
        benchmarkDirectory(auth.manifest.digest),
        BigInt(report.minimumOutputBytes),
      )
      if (storage.state !== 'AVAILABLE')
        throw new AuthError(503, 'BENCHMARK_STORAGE_UNAVAILABLE')
      if (
        body.rerunOf &&
        !(
          await c.query(
            `SELECT id FROM control.benchmark_executions WHERE app_id=$1 AND stand_digest=$2 AND id=$3 UNION ALL SELECT id FROM control.benchmark_runs WHERE app_id=$1 AND stand_digest=$2 AND id=$3`,
            [...args, body.rerunOf],
          )
        ).rowCount
      )
        throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
      id = (
        await c.query(
          `INSERT INTO control.benchmark_executions(app_id,stand_digest,actor_id,review_id,review_digest,rerun_of) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [
            ...args,
            u.userId,
            body.reviewId,
            Buffer.from(body.reviewSha256, 'hex'),
            body.rerunOf ?? null,
          ],
        )
      ).rows[0].id
    } else {
      const row = (
        await c.query(
          'SELECT finished_at FROM control.benchmark_executions WHERE app_id=$1 AND stand_digest=$2 AND id=$3 FOR UPDATE',
          [...args, id],
        )
      ).rows[0]
      if (!row) throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
      if (row.finished_at)
        throw new AuthError(409, 'BENCHMARK_ALREADY_FINISHED')
      await c.query(
        "UPDATE control.benchmark_executions SET lifecycle='STOPPING' WHERE id=$1",
        [id],
      )
    }
    const inserted = (
      await c.query(
        'INSERT INTO control.benchmark_run_commands(run_id,actor_id,action,idempotency_key,request_digest,reason) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
        [id, u.userId, action, key, hash, body.reason],
      )
    ).rows[0]
    return {
      ...(await executionOperation(c, args, inserted.id, u, r.id)),
      status: 'PENDING',
    }
  }
  for (const prefix of ['/v1/control', '/bff/v1'])
    api.post(prefix + '/benchmark-runs/:runId/stop', async (r, reply) => {
      const value = await auth.asSession(
        token(r),
        async (c, u) => {
          authorize(u)
          if (!['owner', 'operator', 'benchmark_runner'].includes(u.role))
            throw new AuthError(403, 'SCOPE_DENIED')
          z.strictObject({}).parse(r.query)
          const { runId } = z.strictObject({ runId: z.uuid() }).parse(r.params)
          return perform(c, u, r, runId)
        },
        typeof r.headers['x-csrf-token'] === 'string'
          ? r.headers['x-csrf-token']
          : '',
      )
      wake()
      return reply
        .code(['PENDING', 'RUNNING'].includes(value.status) ? 202 : 200)
        .header('Location', value.statusUrl)
        .send(value)
    })
  return {
    start: (c: PoolClient, u: User, r: FastifyRequest) => perform(c, u, r),
    wake,
  }
}
