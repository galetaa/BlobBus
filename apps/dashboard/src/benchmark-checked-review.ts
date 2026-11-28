import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { parseExactJson } from '@blobbus/config'
import { preflightReport } from '@blobbus/config/benchmark-review'
import { AuthError } from './password.js'
const digest = (bytes: string) => createHash('sha256').update(bytes).digest()
export function checkedReport(bytes: Buffer) {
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
