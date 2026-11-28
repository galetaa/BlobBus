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
    SELECT analysis,encode(result_digest,'hex') digest,false managed FROM control.benchmark_runs
      WHERE app_id=$1 AND stand_digest=$2 AND id=$3
    UNION ALL SELECT analysis,outcome->>'resultSha256',true FROM control.benchmark_executions
      WHERE app_id=$1 AND stand_digest=$2 AND id=$3`,
    [...args, id],
  )
  if (!row) throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
  if (!row.digest) throw new AuthError(409, 'BENCHMARK_ANALYSIS_UNAVAILABLE')
  try {
    if (row.analysis) {
      const report = benchmarkAnalysis.parse(row.analysis)
      if (report.resultSha256 !== row.digest) throw Error('Invalid source')
      return report
    }
    // Schema 017 and earlier kept only the compact report. Authenticate the
    // original immutable file before projecting additional numeric fields.
    if (!row.managed) return await referenceAnalysis(row.digest)
    const path = join(
      benchmarkDirectory(args[1]!.toString('hex')),
      id,
      'output',
      'result.json',
    )
    const parts: Buffer[] = []
    let size = 0
    for await (const part of createReadStream(path)) {
      const bytes = Buffer.from(part)
      size += bytes.length
      if (size > 2097152) throw Error('Result too large')
      parts.push(bytes)
    }
    const raw = Buffer.concat(parts)
    if (createHash('sha256').update(raw).digest('hex') !== row.digest)
      throw Error('Invalid source')
    return await analyzeArchived(
      JSON.parse(raw.toString()),
      row.digest,
      dirname(path),
    )
  } catch {
    throw new AuthError(503, 'BENCHMARK_ANALYSIS_UNAVAILABLE')
  }
}
