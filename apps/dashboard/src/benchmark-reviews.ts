import { benchmarkDirectory, reviewStorage } from './benchmark-storage.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import {
  diskSnapshot,
  preflightReport,
  reviewCatalog,
  reviewSelection,
  type ReviewSelection,
} from '@blobbus/config/benchmark-review'
import { reason } from '@blobbus/config/job-drafts'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'
import { benchmarkWorker } from './benchmark-worker.js'

type User = Awaited<ReturnType<DashboardAuth['session']>>
const command = reviewSelection.extend({ dryRun: z.literal(true), reason })
const empty = z.strictObject({})
const cli = fileURLToPath(
  new URL('../../benchmark-runner/dist/cli.js', import.meta.url),
)
const execute = promisify(execFile)
const digest = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest()
async function runner(args: string[], signal?: AbortSignal) {
  const { stdout } = await execute(process.execPath, [cli, ...args], {
    encoding: 'buffer',
    maxBuffer: 131072,
    env: { NODE_ENV: 'production' },
    ...(signal ? { signal } : {}),
  })
  return stdout
}
function checkedReport(bytes: Buffer) {
  const raw = parseExactJson(bytes, 131072)
  const report = preflightReport.parse(raw)
  if (!isDeepStrictEqual(raw, report))
    throw new AuthError(503, 'BENCHMARK_REVIEW_INVALID')
  // Hash the runner's original property order, before projecting the wire DTO.
  const { reviewSha256, ...original } = raw as typeof report
  if (
    digest(JSON.stringify(original)).toString('hex') !== reviewSha256 ||
    digest(JSON.stringify(original.manifest) + '\n').toString('hex') !==
      report.manifestSha256
  )
    throw new AuthError(503, 'BENCHMARK_REVIEW_INVALID')
  return raw as typeof report
}
async function processReview(
  c: PoolClient,
  args: Buffer[],
  signal: AbortSignal,
) {
  const { rows } = await c.query(
    `SELECT id,selection FROM control.benchmark_reviews WHERE app_id=$1 AND stand_digest=$2 AND status IN ('RUNNING','PENDING') ORDER BY created_at,id LIMIT 1`,
    args,
  )
  const job = rows[0]
  if (!job) return false
  await c.query(
    "UPDATE control.benchmark_reviews SET status='RUNNING',started_at=coalesce(started_at,now()) WHERE id=$1",
    [job.id],
  )
  let bytes: Buffer, minimum: number
  try {
    const { profileId, seed, content, fee, preset, budgetLimitWei } =
      command.parse(job.selection)
    bytes = await runner(
      [
        'dry-run',
        'core',
        profileId,
        seed,
        content,
        fee,
        preset,
        '--budget-wei',
        budgetLimitWei,
      ],
      signal,
    )
    const { manifest, minimumOutputBytes } = checkedReport(bytes)
    minimum = minimumOutputBytes
    if (
      manifest.scenario !== profileId ||
      String(manifest.seed) !== seed ||
      manifest.content !== content ||
      manifest.fee !== fee ||
      manifest.resources.totalBudgetWei !== budgetLimitWei ||
      (preset === 'training-grid') !== (manifest.mode === 'training-grid') ||
      (preset === 'paired'
        ? manifest.presets.length !== 8
        : preset !== 'training-grid' &&
          (manifest.presets.length !== 1 || manifest.presets[0] !== preset))
    )
      throw Error('BENCHMARK_REVIEW_MISMATCH')
  } catch {
    if (signal.aborted) return false
    await c.query(
      "UPDATE control.benchmark_reviews SET status='FAILED',finished_at=now() WHERE id=$1",
      [job.id],
    )
    return true
  }
  const storage = await reviewStorage(
    benchmarkDirectory(args[1]!.toString('hex')),
    BigInt(minimum),
  )
  await c.query(
    "UPDATE control.benchmark_reviews SET status='SUCCEEDED',storage=$3,report=$2,report_digest=sha256($2),finished_at=now() WHERE id=$1",
    [job.id, bytes, storage],
  )
  return true
}

const columns =
  "id,actor_id,selection->>'profileId' profile,status,created_at,started_at,finished_at,storage"
type ReviewRow = {
  storage: Awaited<ReturnType<typeof reviewStorage>> | null
  id: string
  actor_id: string
  profile: string
  status: string
  created_at: Date
  started_at: Date | null
  finished_at: Date | null
}
function operation(row: ReviewRow, requestId: string) {
  return {
    operationId: row.id,
    action: 'BENCHMARK_DRY_RUN',
    status: row.status,
    statusUrl: '/v1/control/operations/' + row.id,
    actorId: row.actor_id,
    target: { profileId: row.profile },
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
    result:
      row.status === 'SUCCEEDED'
        ? { reviewId: row.id, storage: diskSnapshot.parse(row.storage) }
        : null,
    error: row.status === 'FAILED' ? { code: 'BENCHMARK_REVIEW_FAILED' } : null,
    requestId,
  }
}
const scope = 'app_id=$1 AND stand_digest=$2 AND id=$3 AND (actor_id=$4 OR $5)'
function scopeValues(args: Buffer[], id: string, user: User) {
  return [...args, id, user.userId, user.scopes.includes('operations:read')]
}
export async function reviewStatus(
  c: PoolClient,
  args: Buffer[],
  id: string,
  user: User,
  requestId: string,
) {
  const row = (
    await c.query(
      'SELECT ' + columns + ' FROM control.benchmark_reviews WHERE ' + scope,
      scopeValues(args, id, user),
    )
  ).rows[0]
  if (!row) throw new AuthError(404, 'OPERATION_NOT_FOUND')
  return operation(row, requestId)
}

export function reviewRoutes(
  api: FastifyInstance,
  auth: DashboardAuth,
  token: (r: FastifyRequest) => string | undefined,
  args: Buffer[],
  authorize: (u: User) => void,
) {
  const wake = benchmarkWorker(
    api,
    auth.pool,
    'benchmark-review/' + args.map((v) => v.toString('hex')).join('/'),
    (c, s) => processReview(c, args, s),
  )
  let cached: Promise<z.infer<typeof reviewCatalog>> | undefined
  function catalog() {
    cached ??= runner(['profiles', 'core'])
      .then((bytes) => reviewCatalog.parse(parseExactJson(bytes, 131072)))
      .catch(() => {
        cached = undefined
        throw new AuthError(503, 'BENCHMARK_PROFILES_UNAVAILABLE')
      })
    return cached
  }
  async function validate(body: ReviewSelection) {
    const p = await catalog()
    if (
      !p.profiles.some((r) => r.id === body.profileId) ||
      !Object.values(p.seeds).flat().includes(body.seed) ||
      !p.defaults.content.includes(body.content) ||
      !p.feeProfiles.includes(body.fee) ||
      BigInt(body.budgetLimitWei) > BigInt(p.maxBudgetWei) ||
      (body.preset === 'training-grid' && !p.seeds.training.includes(body.seed))
    )
      throw new AuthError(422, 'INVALID_BENCHMARK_PROFILE')
  }
  for (const prefix of ['/bff/v1', '/v1/control']) {
    api.get(prefix + '/benchmark-profiles', async (r) =>
      auth.asSession(token(r), async (_c, u) => {
        authorize(u)
        empty.parse(r.query)
        return catalog()
      }),
    )
    api.post(prefix + '/benchmark-runs', async (r, reply) => {
      const value = await auth.asSession(
        token(r),
        async (c, u) => {
          authorize(u)
          if (!['owner', 'operator', 'benchmark_runner'].includes(u.role))
            throw new AuthError(403, 'SCOPE_DENIED')
          empty.parse(r.query)
          const body = command.parse(r.body),
            key = z.uuid().parse(r.headers['idempotency-key'])
          const hash = digest(
            JSON.stringify([auth.manifest.appId, auth.manifest.digest, body]),
          )
          const previous = async () => {
            const old = (
              await c.query(
                'SELECT ' +
                  columns +
                  ',request_digest FROM control.benchmark_reviews WHERE actor_id=$1 AND idempotency_key=$2',
                [u.userId, key],
              )
            ).rows[0]
            if (!old) return
            if (!old.request_digest.equals(hash))
              throw new AuthError(409, 'IDEMPOTENCY_KEY_REUSED')
            return operation(old, r.id)
          }
          const replay = await previous()
          if (replay) return replay
          await validate(body)
          const row = (
            await c.query(
              `INSERT INTO control.benchmark_reviews(app_id,stand_digest,actor_id,idempotency_key,selection,request_digest) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(actor_id,idempotency_key) DO NOTHING RETURNING ${columns}`,
              [...args, u.userId, key, body, hash],
            )
          ).rows[0]
          if (row) return operation(row, r.id)
          const winner = await previous()
          if (!winner) throw Error('BENCHMARK_OPERATION_MISSING')
          return winner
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
    api.get(prefix + '/benchmark-reviews/:id', async (r) =>
      auth.asSession(token(r), async (c, u) => {
        authorize(u)
        empty.parse(r.query)
        const { id } = z.strictObject({ id: z.uuid() }).parse(r.params)
        const row = (
          await c.query(
            'SELECT status,report FROM control.benchmark_reviews WHERE ' +
              scope,
            scopeValues(args, id, u),
          )
        ).rows[0]
        if (!row) throw new AuthError(404, 'OPERATION_NOT_FOUND')
        if (row.status !== 'SUCCEEDED')
          throw new AuthError(409, 'BENCHMARK_REVIEW_UNAVAILABLE')
        return checkedReport(row.report)
      }),
    )
  }
}
