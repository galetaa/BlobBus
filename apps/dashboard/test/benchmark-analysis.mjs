import { verifyPublication } from '../../benchmark-runner/test-support/verify-publication.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

export async function verifyAnalysis(report, dir) {
  await verifyPublication(report, dir)
  const stages = {
    outboxToAdmission: ['outboxCommitted', 'accepted'],
    outboxToRpc: ['outboxCommitted', 'rpc'],
    acceptedToRpc: ['accepted', 'rpc'],
    rpcToInclusion: ['rpc', 'included'],
    inclusionToFinality: ['included', 'finalized'],
    outboxToApplication: ['outboxCommitted', 'consumerApplied'],
  }
  for (const policy of report.policies) {
    const content = gunzipSync(
      await readFile(join(dir, policy.journal + '.jsonl.gz')),
    )
    const rows = content
      .toString()
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((v) => JSON.parse(v))
    const events = rows.filter((r) => r.kind === 'EVENT')
    const refused = rows.filter((r) => r.kind === 'REFUSAL')
    assert.equal(
      Object.values(policy.refusals).reduce((n, x) => n + x, 0),
      refused.length,
    )
    for (const phase of ['warmup', 'steady']) {
      const observed = events.filter((r) => r.cohort === phase)
      const finalized = observed.filter((r) => r.finalized !== null)
      const measured = policy[phase]
      assert.equal(measured.offered, observed.length)
      assert.equal(
        measured.uniqueFinalized,
        new Set(finalized.map((r) => r.id)).size,
      )
      assert.equal(
        measured.uniqueFinalizedPayloadBytes,
        finalized.reduce((n, r) => n + r.payloadBytes, 0),
      )
      for (const [key, [start, end]] of Object.entries(stages)) {
        const times = observed
          .filter((r) => r[start] !== null && r[end] !== null)
          .map((r) => r[end] - r[start])
          .sort((a, b) => a - b)
        const sample = measured.conditionalLatencyMs[key]
        assert.equal(sample.count, times.length)
        for (const percentile of [50, 90, 95, 99])
          assert.equal(
            sample['p' + percentile],
            times[Math.ceil((times.length * percentile) / 100) - 1] ?? null,
          )
        assert.equal(sample.min, times.at(0) ?? null)
        assert.equal(sample.max, times.at(-1) ?? null)
      }
    }
  }
}
