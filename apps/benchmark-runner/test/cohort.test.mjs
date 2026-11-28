import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { cohort } from '../dist/cohort.js'
import { study } from '../dist/plan.js'
import { offered, payloadBytes } from '../dist/workload.js'
import { verifyEnvelope, loadApplicationManifest } from '@blobbus/config'

const plan = study()
const row = (id) => plan.core.find((r) => r.id === id)
test('paired generation preserves arrival, producer, class and length schedules when byte content changes', async () => {
  const collect = async (content) =>
    Array.fromAsync(cohort(row('W4-20-100'), 1, content, plan.version, 1000))
  const random = await collect('pseudorandom'),
    zero = await collect('zero80')
  assert.deepEqual(zero, await collect('zero80'))
  assert(zero.length > 12)
  const [header, ...tail] = zero
  assert.equal(header.application.allowedProducerEpochs.length, 119)
  const manifest = loadApplicationManifest(
    Buffer.from(JSON.stringify(header.application) + '\n'),
    header.manifestSha256,
    new Map([
      [header.application.schemas[0].file, Buffer.from(header.schemaFileUtf8)],
    ]),
  )
  const observed = tail.slice(0, -1)
  const digest = createHash('sha256')
  for (const [i, r] of observed.entries()) {
    const other = random[i + 1]
    assert.deepEqual(
      [
        r.offeredAtMs,
        r.ordinal,
        r.envelope.producer,
        r.envelope.streamId,
        r.envelope.serviceClass,
        r.envelope.sequence,
      ],
      [
        other.offeredAtMs,
        other.ordinal,
        other.envelope.producer,
        other.envelope.streamId,
        other.envelope.serviceClass,
        other.envelope.sequence,
      ],
    )
    const payload = Buffer.from(r.envelope.payload.slice(2), 'hex')
    assert.equal(payload.length, 1024)
    assert.equal(payload.filter((b) => b === 0).length, Math.floor(1024 * 0.8))
    const verified = await verifyEnvelope(r.envelope, manifest)
    assert(verified.valid)
    assert.equal(verified.event.eventId, r.envelope.expectedEventId)
    assert.notEqual(r.envelope.expectedEventId, other.envelope.expectedEventId)
    digest.update(JSON.stringify(r) + '\n')
  }
  assert.deepEqual(tail.at(-1), {
    kind: 'complete',
    offered: observed.length,
    offeredRowsSha256: digest.digest('hex'),
  })
})

test('frozen W3 burst increases arrivals during its ten seconds; W5 classes and maximum payloads follow their own streams', () => {
  const burst = [...offered(row('W3-burst'), 1002, 140000, plan.version)]
  assert(
    burst.filter((e) => e.offeredAtMs >= 120000 && e.offeredAtMs < 130000)
      .length > 1600,
  )
  assert(burst.filter((e) => e.offeredAtMs >= 130000).length < 200)
  assert.deepEqual(
    new Set(burst.map((e) => e.payloadBytes)),
    new Set([256, 1024, 8192]),
  )
  assert(burst.every((e, i) => !i || e.offeredAtMs >= burst[i - 1].offeredAtMs))
  const standard = [...offered(row('W5-0-124'), 1, 2000, plan.version)]
  assert(standard.length > 10 && standard.every((e) => e.serviceClass === 2))
  const max = payloadBytes(plan.version, 'W2-100-8192', 1, 1, 8192, 'zero80')
  assert.equal(max.length, 8192)
  assert.equal(max.filter((n) => n === 0).length, 6553)
})

test('file verification rejects a missing footer, changed fee-independent input, oversized line and appended row', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path')
  const { verifyCohort } = await import('../dist/verify-cohort.js')
  const dir = mkdtempSync(join(tmpdir(), 'bb-study-verify-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'rows.jsonl')
  const rows = await Array.fromAsync(
    cohort(row('W1-01'), 1, 'zero80', plan.version),
  )
  const dump = (records) =>
    writeFileSync(path, records.map((r) => JSON.stringify(r) + '\n').join(''))
  dump(rows)
  const result = await verifyCohort(path)
  assert.equal(result.offered, rows.length - 2)
  assert.equal(result.offeredRowsSha256, rows.at(-1).offeredRowsSha256)
  dump(rows.slice(0, -1))
  await assert.rejects(verifyCohort(path), /COHORT_TRUNCATED/)
  dump([rows[0], { ...rows[1], offeredAtMs: 0 }])
  await assert.rejects(verifyCohort(path), /COHORT_REPLAY_MISMATCH/)
  dump([...rows, { kind: 'complete' }])
  await assert.rejects(verifyCohort(path), /COHORT_TRAILING_ROWS/)
  writeFileSync(path, ' '.repeat(1048577))
  await assert.rejects(verifyCohort(path), /COHORT_LINE_TOO_LARGE/)
})
