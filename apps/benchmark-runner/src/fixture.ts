import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseExactJson, verifyEnvelope } from '@blobbus/config'
import { readApplication } from '@blobbus/config/files'
import {
  BATCH_OVERHEAD_BYTES,
  address,
  bytes32,
  encodedBatchSize,
  encodeBatch,
  type Bytes32,
  type VerifiedRecord,
} from '@blobbus/protocol'
import type { QueueHead } from '@blobbus/scheduler'
import { initialScore } from './amfs.js'
import { digest, study } from './plan.js'
import { selectPreset } from './presets.js'

// This signed acceptance corpus is a common codec/selection smoke test.
// Synthetic acceptedAt values come from the file order, never a signer's clock.
export async function fixtureReplay() {
  const local = (path: string) =>
    fileURLToPath(new URL('../../../' + path, import.meta.url))
  const application = readApplication(
    local('fixtures/gpu-acceptance/application.json'),
    readFileSync(
      local('fixtures/gpu-acceptance/application.sha256'),
      'utf8',
    ).trim(),
    local('packages/config/schemas'),
  )
  const bytes = readFileSync(local('fixtures/gpu-acceptance/events.json'))
  const sha = digest(bytes)
  if (
    sha !== 'e18cc96214b97adcb63d13d7c95e6bdca143b7ee3ef72e577586e16b46ad7439'
  )
    throw Error('SMOKE_CORPUS_CHANGED')
  const events = parseExactJson(bytes, 1048576)
  if (!Array.isArray(events) || events.length !== 60)
    throw Error('INVALID_FIXTURE')
  const verified = new Map<Bytes32, VerifiedRecord>(),
    lanes = new Map<Bytes32, QueueHead[]>()
  for (const [acceptedAtMs, envelope] of events.entries()) {
    const result = await verifyEnvelope(envelope, application)
    if (!result.valid) throw Error(result.reason)
    const event = result.event,
      r = event.record
    const lane = lanes.get(event.laneId) ?? []
    if (
      verified.has(event.eventId) ||
      r.sequence !== BigInt(lane.length + 1) ||
      r.previousEventId !== (lane.at(-1)?.eventId ?? '0x' + '00'.repeat(32))
    )
      throw Error('INVALID_FIXTURE_PREFIX')
    verified.set(event.eventId, event)
    lane.push({
      acceptedAtMs,
      eventId: event.eventId,
      laneId: event.laneId,
      producer: address(r.producer),
      sequence: r.sequence,
      previousEventId: bytes32(r.previousEventId),
      effectiveDeadlineMs:
        acceptedAtMs + [15000, 60000, 300000][r.serviceClass - 1]!,
      marginalBytes:
        encodedBatchSize([(r.payload.length - 2) / 2]) - BATCH_OVERHEAD_BYTES,
    })
    lanes.set(event.laneId, lane)
  }
  const prefixes = [...lanes.values()].map((lane) => {
    let deadline = Infinity
    return lane
      .map((_, i) => lane[lane.length - i - 1]!)
      .map((h) => {
        deadline = Math.min(deadline, h.effectiveDeadlineMs)
        return { ...h, effectiveDeadlineMs: deadline }
      })
      .reverse()
  })
  const studyPlan = study()
  const decisions = studyPlan.presets.map((preset) => {
    const selection = selectPreset(preset, {
      prefixes,
      nowMs: 60059,
      guardMs: 2000,
      normalReservePercent: 20,
      fair: { round: 0n, cursor: null, accounts: [] },
      score: initialScore(),
    })
    const records = selection.candidate.records.map(
      (h) => verified.get(h.eventId)!,
    )
    const exact = encodeBatch(records[0]!.context, records)
    if (selection.candidate.bytes !== exact.byteLength)
      throw Error('ENCODED_SIZE_MISMATCH')
    return {
      preset,
      trigger: selection.candidate.reason,
      records: records.length,
      encodedBytes: exact.byteLength,
      batchSha256: digest(exact),
    }
  })
  return {
    mode: 'signed-fixture-selection',
    freezeSha256: studyPlan.freezeSha256,
    offeredSha256: sha,
    offeredCount: verified.size,
    lanes: lanes.size,
    decisions,
  }
}
