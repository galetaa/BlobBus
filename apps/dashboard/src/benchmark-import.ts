import { fileURLToPath } from 'node:url'
import { analyzeArchived } from '../../benchmark-runner/dist/core-analysis.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import {
  benchmarkReport,
  benchmarkPolicy,
  fingerprint,
} from '@blobbus/config/benchmark-view'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'

const root = new URL('../../../infra/evidence/benchmark-core/', import.meta.url)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const verificationPin =
  '4638010c3d04a6db92d0944ac7e26bc47bf8ad5aaeb91fcd7c9f81e8c8e4cf82'
const verified = z.object({
  runtimeCommit: z.string(),
  verifiedRuns: z.array(
    z.object({
      verified: z.literal(true),
      directory: z
        .string()
        .regex(/^W[1-5]-[a-z0-9-]+\/(low|medium|high)\/[0-9]+$/i),
      resultSha256: fingerprint,
    }),
  ),
})
async function pinnedBytes(path: string, pin: string, limit = 262144) {
  const buffers: Buffer[] = []
  let length = 0
  for await (const chunk of createReadStream(new URL(path, root))) {
    const bytes = chunk as Buffer
    length += bytes.length
    if (length > limit) throw Error('BENCHMARK_INPUT_TOO_LARGE')
    buffers.push(bytes)
  }
  const bytes = Buffer.concat(buffers, length)
  if (sha(bytes) !== pin) throw Error('BENCHMARK_EVIDENCE_CHANGED')
  return bytes
}
async function pinned(path: string, pin: string) {
  return JSON.parse((await pinnedBytes(path, pin)).toString('utf8'))
}
async function workloadDomain(path: string, pin: string) {
  const gz = createGunzip()
  const compressed = await pinnedBytes(path, pin, 32 * 1024 * 1024)
  gz.end(compressed)
  let pending = Buffer.alloc(0)
  try {
    for await (const chunk of gz) {
      pending = Buffer.concat([pending, chunk])
      const end = pending.indexOf(10)
      if (end > 131072) throw Error('STUDY_HEADER_TOO_LARGE')
      if (end !== -1)
        return z
          .object({
            kind: z.literal('manifest'),
            application: z.object({
              appId: z.string(),
              chainId: z.string(),
              registry: z.string(),
            }),
          })
          .parse(JSON.parse(pending.subarray(0, end).toString())).application
      if (pending.length > 131072) break
    }
    throw Error('STUDY_HEADER_MISSING')
  } finally {
    gz.destroy()
  }
}
export async function referenceAnalysis(digest: string) {
  const index = verified.parse(
    await pinned('verification.json', verificationPin),
  )
  const ref = index.verifiedRuns.find(
    (row) => row.verified && row.resultSha256 === digest,
  )
  if (!ref) throw Error('REFERENCE_NOT_FOUND')
  return analyzeArchived(
    await pinned(ref.directory + '/result.json', digest),
    digest,
    fileURLToPath(new URL(ref.directory + '/', root)),
  )
}
async function referenceReports() {
  const index = verified.parse(
    await pinned('verification.json', verificationPin),
  )
  const reports = []
  for (const v of index.verifiedRuns) {
    const document = await pinned(v.directory + '/result.json', v.resultSha256)
    const result = z
      .object({
        source: z.literal('SIMULATED_EXOGENOUS'),
        status: z.literal('COMPLETED'),
        offered: z.number().int(),
        inputDigest: fingerprint,
        manifestSha256: fingerprint,
        files: z.array(z.object({ file: z.string(), sha256: fingerprint })),
        results: z.array(benchmarkPolicy).length(8),
      })
      .parse(document)
    const raw = await pinned(
      v.directory + '/manifest.json',
      result.manifestSha256,
    )
    const policies = result.results
    const unresolvedAttempts = policies.reduce(
      (sum, p) => sum + p.provisional + p.unmined,
      0,
    )
    const input = result.files.find((f) => f.file === 'cohort.jsonl.gz')
    if (!input) throw Error('MISSING_SIGNED_COHORT')
    const domain = await workloadDomain(
      v.directory + '/cohort.jsonl.gz',
      input.sha256,
    )
    reports.push({
      analysis: await analyzeArchived(
        document,
        v.resultSha256,
        fileURLToPath(new URL(v.directory + '/', root)),
      ),
      report: benchmarkReport.parse({
        sourceCommit: index.runtimeCommit,
        resultSha256: v.resultSha256,
        manifestSha256: result.manifestSha256,
        offeredRowsSha256: result.inputDigest,
        workloadAppId: domain.appId,
        workloadChainId: domain.chainId,
        workloadRegistry: domain.registry,
        manifest: raw,
        summary: {
          scenario: raw.scenario,
          seed: String(raw.seed),
          content: raw.content,
          fee: raw.fee,
          horizonMs: raw.horizonMs,
          environment: 'LOCAL_SIMULATION',
          source: result.source,
          lifecycle: result.status,
          completeness: unresolvedAttempts
            ? 'UNRESOLVED'
            : policies.some((p) => p.completeness === 'CENSORED')
              ? 'CENSORED'
              : 'COMPLETE',
          unresolvedAttempts,
          policyCount: policies.length,
          offered: result.offered,
        },
        policies,
      }),
    })
  }
  return reports
}
// A repeated import on this stand returns the original immutable run IDs.
export async function importReferenceRuns(
  auth: DashboardAuth,
  token: string | undefined,
  csrf: string,
  key: string,
) {
  const allowed = (user: {
    role: string
    appIds: string[]
    scopes: string[]
  }) => {
    if (
      user.role !== 'owner' ||
      !user.appIds.includes(auth.manifest.appId) ||
      !['benchmarks:read', 'benchmarks:import'].every((scope) =>
        user.scopes.includes(scope),
      )
    )
      throw new AuthError(403, 'SCOPE_DENIED')
  }
  const app = Buffer.from(auth.manifest.appId.slice(2), 'hex'),
    stand = Buffer.from(auth.manifest.digest, 'hex')
  async function receipt(c: PoolClient, userId: string) {
    const r = (
      await c.query(
        'SELECT id,app_id,stand_digest,run_ids FROM control.benchmark_imports WHERE actor_id=$1 AND idempotency_key=$2',
        [userId, key],
      )
    ).rows[0]
    if (!r) return null
    if (!r.app_id.equals(app) || !r.stand_digest.equals(stand))
      throw new AuthError(409, 'IDEMPOTENCY_CONFLICT')
    return { operationId: r.id as string, runIds: r.run_ids as string[] }
  }
  const previous = await auth.asOwner(token, csrf, async (c, user) => {
    allowed(user)
    return receipt(c, user.userId)
  })
  if (previous) return previous
  const reports = await referenceReports().catch(() => {
    throw new AuthError(503, 'BENCHMARK_REFERENCE_UNAVAILABLE')
  })
  return auth.asOwner(token, csrf, async (c, user) => {
    allowed(user)
    const concurrent = await receipt(c, user.userId)
    if (concurrent) return concurrent
    const runIds: string[] = []
    for (const { report, analysis } of reports) {
      const result = Buffer.from(report.resultSha256, 'hex'),
        encoded = Buffer.from(JSON.stringify(report) + '\n')
      await c.query(
        `INSERT INTO control.benchmark_runs(app_id,stand_digest,result_digest,imported_by,status,completeness,summary,report,artifact_digest,analysis)
    VALUES($1,$2,$3,$4,'COMPLETED',$5,$6,$7,sha256($7),$8) ON CONFLICT(app_id,stand_digest,result_digest) DO NOTHING`,
        [
          app,
          stand,
          result,
          user.userId,
          report.summary.completeness,
          report.summary,
          encoded,
          analysis,
        ],
      )
      const saved = await c.query(
        'SELECT id FROM control.benchmark_runs WHERE app_id=$1 AND stand_digest=$2 AND result_digest=$3',
        [app, stand, result],
      )
      runIds.push(saved.rows[0].id)
    }
    const logged = await c.query(
      'INSERT INTO control.benchmark_imports(actor_id,idempotency_key,app_id,stand_digest,release_digest,run_ids) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [
        user.userId,
        key,
        app,
        stand,
        Buffer.from(verificationPin, 'hex'),
        runIds,
      ],
    )
    return { operationId: logged.rows[0].id as string, runIds }
  })
}
