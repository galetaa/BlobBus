import { projectAnalysis } from '@blobbus/config/benchmark-analysis'
import { analyzeArchived } from '../../benchmark-runner/dist/core-analysis.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolClient } from 'pg'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { reviewSelection } from '@blobbus/config/benchmark-review'
import {
  benchmarkPolicy,
  benchmarkProgress,
  executionOutcome,
  fingerprint,
} from '@blobbus/config/benchmark-view'
import {
  decideTerminal,
  syncDirectory,
} from '../../benchmark-runner/dist/core-stop.js'
import { benchmarkDirectory, reviewStorage } from './benchmark-storage.js'
import { benchmarkWorker } from './benchmark-worker.js'

const managed = fileURLToPath(
  new URL('../../benchmark-runner/dist/managed-core.js', import.meta.url),
)
const receipt = z.union([
  z.strictObject({ resultSha256: fingerprint }),
  z.strictObject({
    error: z.enum([
      'STALE_DRY_RUN',
      'DRY_RUN_INFEASIBLE',
      'INSUFFICIENT_STORAGE',
      'WORKER_EXITED',
      'BENCHMARK_EXECUTION_FAILED',
    ]),
  }),
])
const result = z.object({
  status: z.enum(['COMPLETED', 'STOPPED']),
  manifestSha256: fingerprint,
  reviewSha256: fingerprint,
  inputDigest: fingerprint,
  offered: z.number().int().nonnegative(),
  stop: executionOutcome.shape.stop,
  results: z
    .array(
      benchmarkPolicy.extend({
        configuration: z.object({ journal: z.string() }).optional(),
      }),
    )
    .min(1)
    .max(100),
})
async function optional(path: string, max: number) {
  try {
    const fd = await open(path, 'r')
    try {
      const stat = await fd.stat()
      if (!stat.isFile() || stat.size > max) throw Error('INVALID_RUN_DATA')
      return await fd.readFile()
    } finally {
      await fd.close()
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
export function executionWorker(
  api: FastifyInstance,
  pool: Pool,
  args: Buffer[],
) {
  const root = benchmarkDirectory(args[1]!.toString('hex'))
  const children = new Set<string>(),
    launchErrors = new Set<string>()
  async function next(c: PoolClient) {
    const row = (
      await c.query(
        `SELECT e.id,e.initialized,e.lifecycle,e.observation_error,encode(e.review_digest,'hex') sha,r.selection,convert_from(r.report,'UTF8')::jsonb->>'manifestSha256' manifest_sha, convert_from(r.report,'UTF8')::jsonb#>>'{workload,offeredRowsSha256}' input_sha FROM control.benchmark_executions e JOIN control.benchmark_reviews r ON r.id=e.review_id
    WHERE e.app_id=$1 AND e.stand_digest=$2 AND e.finished_at IS NULL ORDER BY e.created_at,e.id LIMIT 1`,
        args,
      )
    ).rows[0]
    if (!row) return false
    const id = z.uuid().parse(row.id),
      dir = join(root, id),
      out = join(dir, 'output')
    let progress: z.infer<typeof benchmarkProgress> | null = null
    async function fail(code: string) {
      await c.query(
        "UPDATE control.benchmark_executions SET lifecycle='FAILED',finished_at=now(),error_code=$2,progress=coalesce($3,progress),started_at=coalesce(started_at,$4) WHERE id=$1 AND finished_at IS NULL",
        [id, code, progress, progress?.startedAt ?? null],
      )
      return true
    }
    async function observation(issue: string | null) {
      if (issue !== row.observation_error)
        await c.query(
          'UPDATE control.benchmark_executions SET observation_error=$2 WHERE id=$1 AND finished_at IS NULL',
          [id, issue],
        )
    }
    try {
      if (!row.initialized) {
        if ((await reviewStorage(root, 0n)).state !== 'AVAILABLE')
          throw Error('Storage unavailable')
        await mkdir(dir, { mode: 0o700, recursive: true })
        syncDirectory(root)
      }
      // A missing initialized directory cannot attest to the old process or
      // its journals. Wait for the original storage before resuming observation.
      const stat = await lstat(dir)
      if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0
      )
        throw Error('Invalid directory')
    } catch {
      await observation('BENCHMARK_STORAGE_UNAVAILABLE')
      return false
    }
    if (!row.initialized)
      await c.query(
        'UPDATE control.benchmark_executions SET initialized=true WHERE id=$1',
        [id],
      )
    async function storageUnavailable() {
      await observation('BENCHMARK_STORAGE_UNAVAILABLE')
      return false
    }
    let bytes
    try {
      if (row.lifecycle === 'STOPPING') decideTerminal(dir, 'STOP')
      bytes = await optional(join(dir, 'outcome.json'), 1024)
    } catch (error) {
      if (error instanceof Error && 'syscall' in error)
        return storageUnavailable()
      return fail('BENCHMARK_RESULT_INVALID')
    }
    let progressInvalid = false
    try {
      const sample = await optional(join(out, 'progress.json'), 65536)
      progress = sample
        ? benchmarkProgress.parse(JSON.parse(sample.toString()))
        : null
    } catch (error) {
      if (error instanceof Error && 'syscall' in error)
        return storageUnavailable()
      if (bytes) return fail('BENCHMARK_PROGRESS_INVALID')
      progressInvalid = true
    }
    await observation(progressInvalid ? 'BENCHMARK_PROGRESS_INVALID' : null)
    if (bytes) {
      let marker
      try {
        marker = receipt.parse(JSON.parse(bytes.toString()))
      } catch {
        return fail('BENCHMARK_RESULT_INVALID')
      }
      if ('error' in marker) return fail(marker.error)
      let outcome, status, analysis
      try {
        const raw = await optional(join(out, 'result.json'), 2097152)
        if (
          !raw ||
          createHash('sha256').update(raw).digest('hex') !== marker.resultSha256
        )
          throw Error('Invalid result')
        const document = JSON.parse(raw.toString())
        const r = result.parse(document)
        // A detached process may finish with the previous runner after a deployment.
        // Additional metrics can be recovered later from the authenticated journals.
        analysis = await analyzeArchived(
          document,
          marker.resultSha256,
          out,
        ).catch(() => {
          // A finalized result already contains latency and cost denominators
          // in newer releases, even when a journal volume is temporarily offline.
          try {
            return projectAnalysis(document, marker.resultSha256)
          } catch {
            return null
          }
        })
        if (
          row.sha !== r.reviewSha256 ||
          row.manifest_sha !== r.manifestSha256 ||
          (r.stop?.phase !== 'GENERATING' && row.input_sha !== r.inputDigest) ||
          (r.status === 'STOPPED') !== !!r.stop
        )
          throw Error('Invalid approval')
        status = r.status
        const states = r.results.map((p) => p.completeness)
        outcome = executionOutcome.parse({
          ...r,
          ...marker,
          completeness: states.includes('UNRESOLVED')
            ? 'UNRESOLVED'
            : states.includes('CENSORED')
              ? 'CENSORED'
              : 'COMPLETE',
          policies: r.results.map((p) => ({
            ...p,
            journal: p.configuration?.journal ?? p.preset,
          })),
        })
      } catch (error) {
        if (error instanceof Error && 'syscall' in error)
          return storageUnavailable()
        return fail('BENCHMARK_RESULT_INVALID')
      }
      await c.query(
        'UPDATE control.benchmark_executions SET lifecycle=$2,progress=$3,outcome=$4,analysis=$7,report=$6,report_digest=sha256($6),started_at=coalesce(started_at,$5),finished_at=now() WHERE id=$1 AND finished_at IS NULL',
        [
          id,
          status,
          progress,
          outcome,
          progress?.startedAt ?? null,
          Buffer.from(JSON.stringify(outcome) + '\n'),
          analysis,
        ],
      )
      return true
    }
    if (progress)
      await c.query(
        "UPDATE control.benchmark_executions SET lifecycle=CASE WHEN lifecycle='PREPARING' THEN 'RUNNING' ELSE lifecycle END,started_at=coalesce(started_at,$2),progress=$3 WHERE id=$1 AND progress IS DISTINCT FROM $3::jsonb",
        [id, progress.startedAt, progress],
      )
    if (launchErrors.delete(id)) return fail('BENCHMARK_RUNNER_UNAVAILABLE')
    if (!children.has(id)) {
      const s = reviewSelection.strip().parse(row.selection)
      const child = spawn(
        'flock',
        [
          '-n',
          '-E',
          '75',
          '-F',
          join(dir, 'worker.lock'),
          process.execPath,
          managed,
          dir,
          s.profileId,
          s.seed,
          s.content,
          s.fee,
          s.preset,
          '--budget-wei',
          s.budgetLimitWei,
          '--review-sha256',
          row.sha,
        ],
        {
          stdio: 'ignore',
          detached: true,
          env: { NODE_ENV: 'production', PATH: process.env.PATH },
        },
      )
      children.add(id)
      // The kernel lock survives the BFF. Contention means another worker owns
      // the simulation. The receipt, rather than this process handle, settles it.
      const launched = await new Promise<boolean>((resolve) => {
        child.once('spawn', () => resolve(true))
        child.once('error', () => resolve(false))
      })
      child.once('close', (code) => {
        children.delete(id)
        if (code !== null && code !== 0 && code !== 75) launchErrors.add(id)
      })
      child.unref()
      if (!launched) {
        children.delete(id)
        return fail('BENCHMARK_RUNNER_UNAVAILABLE')
      }
    }
    return false
  }
  return benchmarkWorker(
    api,
    pool,
    'benchmark-execution/' + args.map((b) => b.toString('hex')).join('/'),
    next,
  )
}
