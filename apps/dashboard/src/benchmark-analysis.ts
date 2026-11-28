import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PoolClient } from 'pg'
import { benchmarkAnalysis } from '@blobbus/config/benchmark-analysis'
import { analyzeArchived } from './benchmark-legacy-analysis.js'
import { referenceAnalysis } from './benchmark-import.js'
import { benchmarkDirectory } from './benchmark-storage.js'
import { AuthError } from './password.js'

export async function readAnalysis(c: PoolClient, args: Buffer[], id: string) {
  const {
    rows: [row],
  } = await c.query(
    `
    SELECT coalesce(cache.analysis,src.analysis) analysis,src.digest,src.managed FROM (
      SELECT id,analysis,encode(result_digest,'hex') digest,false managed FROM control.benchmark_runs
        WHERE app_id=$1 AND stand_digest=$2 AND id=$3
      UNION ALL SELECT id,analysis,outcome->>'resultSha256',true FROM control.benchmark_executions
        WHERE app_id=$1 AND stand_digest=$2 AND id=$3
    ) src LEFT JOIN control.benchmark_recovered_analysis cache
      ON cache.run_id=src.id AND encode(cache.result_digest,'hex')=src.digest`,
    [...args, id],
  )
  if (!row) throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
  if (!row.digest) throw new AuthError(409, 'BENCHMARK_ANALYSIS_UNAVAILABLE')
  let stored
  if (row.analysis) {
    const parsed = benchmarkAnalysis.safeParse(row.analysis)
    if (!parsed.success || parsed.data.resultSha256 !== row.digest)
      throw new AuthError(503, 'BENCHMARK_ANALYSIS_UNAVAILABLE')
    stored = parsed.data
    if (stored.policies.every((p) => p.publication)) return stored
  }
  let recovered
  try {
    recovered = row.managed
      ? await managedAnalysis(args[1]!.toString('hex'), id, row.digest)
      : await referenceAnalysis(row.digest)
  } catch {
    if (stored) return stored
    throw new AuthError(503, 'BENCHMARK_ANALYSIS_UNAVAILABLE')
  }
  await c.query(
    "INSERT INTO control.benchmark_recovered_analysis(run_id,result_digest,analysis) VALUES($1,decode($2,'hex'),$3) ON CONFLICT(run_id) DO NOTHING",
    [id, row.digest, recovered],
  )
  return recovered
}
async function managedAnalysis(stand: string, id: string, digest: string) {
  const path = join(benchmarkDirectory(stand), id, 'output', 'result.json')
  const parts: Buffer[] = []
  let size = 0
  for await (const part of createReadStream(path)) {
    const bytes = Buffer.from(part)
    size += bytes.length
    if (size > 2097152) throw Error('Result too large')
    parts.push(bytes)
  }
  const raw = Buffer.concat(parts)
  if (createHash('sha256').update(raw).digest('hex') !== digest)
    throw Error('Invalid source')
  return await analyzeArchived(
    JSON.parse(raw.toString()),
    digest,
    dirname(path),
  )
}
