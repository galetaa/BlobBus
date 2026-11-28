import type { z } from 'zod'
import type { preflightReport } from '@blobbus/config/benchmark-review'

export function BenchmarkManifest({
  report,
}: {
  report: Pick<z.infer<typeof preflightReport>, 'manifest' | 'manifestSha256'>
}) {
  return (
    <details>
      <summary>Манифест и параметры политик</summary>
      <dl className="bench-values">
        <dt>SHA-256 манифеста</dt>
        <dd>{report.manifestSha256}</dd>
      </dl>
      <pre className="bench-manifest">
        {JSON.stringify(report.manifest, null, 2)}
      </pre>
    </details>
  )
}
