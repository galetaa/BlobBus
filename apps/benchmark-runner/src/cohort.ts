import {
  encodeCursor,
  restoreCursor,
  type CohortPause,
  type CohortResume,
  type HeldOffer,
} from './cohort-checkpoint.js'
import type { AdversarialScenario } from './faults.js'
import { randomStream } from './random.js'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { bytesToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  loadApplicationManifest,
  sha256Hex,
  verifyEnvelope,
} from '@blobbus/config'
import {
  address,
  bytes32,
  deriveAppId,
  deriveStreamId,
  hashEvent,
  hashPayload,
  schemaIdFromExactBytes,
  type VerifiedRecord,
} from '@blobbus/protocol'
import {
  offered,
  payloadBytes,
  type CoreRow,
  type BoundaryScenario,
  preloadedPoints,
  type Content,
} from './workload.js'

const schemaFile = 'BenchmarkOctets.v1.json',
  origin = 1700000000000
const zero = bytes32('0x' + '00'.repeat(32))

// Public simulation signers, derived solely from a constant fixture label.
// This path has no RPC client, transaction signing or funding operations.
function fixtureAccount(index: number) {
  const value = createHash('sha256')
    .update('BlobBus public research fixture signer v1/' + index)
    .digest('hex')
  return privateKeyToAccount(bytes32('0x' + value))
}
export async function* cohort(
  row: CoreRow,
  seed: number,
  content: Content,
  version: string,
  horizonMs = 1920000,
  options: {
    scenarioId?: string
    stopGeneration?: () => boolean
    onVerifiedOffer?: (event: VerifiedRecord, atMs: number) => void
    onVerifiedPreload?: (event: VerifiedRecord) => void
    boundary?: BoundaryScenario
    adversarial?: AdversarialScenario
    pause?: CohortPause
    resume?: CohortResume
  } = {},
) {
  if (!Number.isSafeInteger(horizonMs) || horizonMs < 1 || horizonMs > 1920000)
    throw Error('INVALID_OFFERED_HORIZON')
  const schema = readFileSync(
    new URL('../../../packages/config/schemas/' + schemaFile, import.meta.url),
  )
  const appId = deriveAppId('benchmark')
  const registry = address('0x' + 'b1'.repeat(20)),
    chainId = '4311928'
  const schemaId = schemaIdFromExactBytes(schema),
    eventType = 1001
  const accounts = Array.from({ length: row.producerCount ?? 20 }, (_, i) =>
    fixtureAccount(i),
  )
  const lanes = accounts.map((account, index) =>
    Array.from(
      { length: row.hotProducer?.index === index ? row.hotProducer.lanes : 1 },
      (_, i) => ({
        producer: address(account.address.toLowerCase()),
        streamId: deriveStreamId(appId, 'p' + index + '-lane-' + i),
        producerEpoch: '1',
        serviceClasses: [1, 2, 3],
      }),
    ),
  )
  const application = {
    protocolVersion: 1,
    codecVersion: 1,
    domainName: 'BlobBus',
    domainVersion: '1',
    registry,
    chainId,
    appId,
    allowedProducerEpochs: lanes.flat(),
    schemas: [
      { eventType, file: schemaFile, schemaId, sha256: sha256Hex(schema) },
    ],
  }
  const manifestBytes = Buffer.from(JSON.stringify(application) + '\n')
  const manifest = loadApplicationManifest(
    manifestBytes,
    sha256Hex(manifestBytes),
    new Map([[schemaFile, schema]]),
  )
  const header = {
    kind: 'manifest' as const,
    source: options.boundary ? 'SYNTHETIC_PRELOADED' : 'SYNTHETIC_OFFERED',
    scenario: options.scenarioId ?? row.id,
    version,
    seed,
    content,
    ...(options.boundary
      ? {
          preloadedEvents: options.boundary.preloadedEvents,
          admission: 'bypassed',
          cases: options.boundary.cases,
        }
      : { offeredHorizonMs: horizonMs }),
    signingDomain: 'public-test-fixture',
    application,
    manifestSha256: manifest.digest,
    schemaFileUtf8: schema.toString('utf8'),
  }
  const faults = options.adversarial
  const inputSha256 = createHash('sha256').update(JSON.stringify([
    row, seed, content, version, horizonMs, options.scenarioId ?? row.id,
    options.boundary ?? null, faults ?? null, manifest.digest,
  ])).digest('hex')
  const restored = options.resume
    ? await restoreCursor(options.resume, inputSha256, application.allowedProducerEpochs.length)
    : undefined
  const saved = restored?.data
  if (saved && ((saved.source.kind === 'preloaded') !== !!options.boundary))
    throw Error('COHORT_CURSOR_INPUT_MISMATCH')
  const tips = new Map<string, { sequence: bigint; id: typeof zero }>()
  if (saved) {
    const streams = new Set(application.allowedProducerEpochs.map(grant => grant.streamId))
    let generated = 0n
    for (const [stream, sequence, id] of saved.tips) {
      if (!streams.has(stream) || tips.has(stream) || sequence === '0')
        throw Error('COHORT_CURSOR_INVALID_TIP')
      tips.set(stream, { sequence: BigInt(sequence), id })
      generated += BigInt(sequence)
    }
    const consumed = saved.source.kind === 'offered' ? saved.source.cursor.nextOrdinal - 1 : saved.source.index
    if (generated !== BigInt(consumed) || (saved.source.kind === 'preloaded' && saved.rows !== consumed))
      throw Error('COHORT_CURSOR_POSITION_MISMATCH')
  }
  const hash = restored?.hashState ?? createHash('sha256')
  const chooseDuplicate = randomStream(version, seed, row.id, 'fault-duplicate', saved?.duplicateOffset)
  const chooseInvalid = randomStream(version, seed, row.id, 'fault-invalid-signature', saved?.invalidOffset)
  let pending: HeldOffer | undefined = saved?.pending ?? undefined
  if (pending) {
    const checked = await verifyEnvelope(pending.envelope, manifest)
    const injection = faults?.injections.find(entry => entry.offeredOrdinal === pending!.ordinal)
    if (injection?.kind !== 'withhold-predecessor' ||
        pending.generatedAtMs + injection.releaseAfterMs !== pending.offeredAtMs ||
        !checked.valid || checked.event.eventId !== pending.envelope.expectedEventId)
      throw Error('COHORT_CURSOR_INVALID_HELD_OFFER')
  }
  let count = saved?.rows ?? 0
  let rowBytes = saved?.rowBytes ?? 0
  function track<T>(record: T) {
    const bytes = Buffer.from(JSON.stringify(record) + '\n')
    hash.update(bytes)
    rowBytes += bytes.length
    count++
    return record
  }
  let preloadIndex = saved?.source.kind === 'preloaded' ? saved.source.index : 0
  const workloads = options.boundary ? undefined
    : offered(row, seed, horizonMs, version, saved?.source.kind === 'offered' ? saved.source.cursor : undefined)
  const points = workloads ?? preloadedPoints(options.boundary!, preloadIndex)
  if (!restored) yield header
  for (;;) {
    // All emissions for the preceding ordinal (including its duplicate and
    // conflicting occurrence) must reach the consumer before this boundary.
    if (options.pause?.requested()) {
      const cursor = encodeCursor({
        format: 'bb1-cohort-cursor-v1',
        inputSha256,
        source: workloads ? { kind: 'offered', cursor: workloads.checkpoint() } : { kind: 'preloaded', index: preloadIndex },
        tips: Array.from(tips, ([stream, tip]) => [stream, tip.sequence.toString(), tip.id]),
        duplicateOffset: chooseDuplicate.position(),
        invalidOffset: chooseInvalid.position(),
        pending: pending ?? null,
        rows: count,
        rowBytes,
        rowsSha256: hash.copy().digest('hex'),
      })
      if (await options.pause.save(cursor) !== 'continue') return
    }
    const next = points.next()
    if (next.done) {
      if (!pending) break
      const trailing = pending
      pending = undefined
      yield track(trailing)
      continue
    }
    const point = next.value
    if (options.boundary) preloadIndex++
    if (options.stopGeneration?.()) {
      yield {
        kind: 'stopped' as const,
        offered: count,
        offeredRowsSha256: hash.digest('hex'),
      }
      return
    }
    if (pending && pending.offeredAtMs <= point.offeredAtMs) {
      yield track(pending)
      pending = undefined
    }
    const injection = faults?.injections.find(
      (v) => v.offeredOrdinal === point.ordinal,
    )
    const grant = lanes[point.producerIndex]![point.laneIndex]!,
      tip = tips.get(grant.streamId)
    const payload = payloadBytes(
      version,
      row.id,
      seed,
      point.ordinal,
      injection?.kind === 'max-size'
        ? injection.payloadBytes
        : point.payloadBytes,
      content,
    )
    const fields = {
      appId,
      producer: grant.producer,
      streamId: grant.streamId,
      producerEpoch: 1n,
      sequence: (tip?.sequence ?? 0n) + 1n,
      previousEventId: tip?.id ?? zero,
      schemaId,
      eventType,
      serviceClass: point.serviceClass,
      createdAtMs: BigInt(origin + point.offeredAtMs),
      payloadHash: hashPayload(payload),
    }
    const id = hashEvent(manifest.domain, fields)
    const envelope = {
      protocolVersion: 1,
      registry,
      chainId,
      appId,
      producer: grant.producer,
      streamId: grant.streamId,
      producerEpoch: '1',
      sequence: String(fields.sequence),
      previousEventId: fields.previousEventId,
      schemaId,
      eventType,
      serviceClass: point.serviceClass,
      createdAtMs: String(fields.createdAtMs),
      payload: bytesToHex(payload),
      signature: await accounts[point.producerIndex]!.sign({ hash: id }),
      expectedEventId: id,
    }
    const checked = await verifyEnvelope(envelope, manifest)
    if (!checked.valid || checked.event.eventId !== id)
      throw Error('GENERATED_EVENT_VERIFICATION_FAILED')
    if (options.boundary) {
      options.onVerifiedPreload?.(checked.event)
      tips.set(grant.streamId, { sequence: fields.sequence, id })
      yield track({
        kind: 'preloaded' as const,
        ordinal: point.ordinal,
        queueAtMs: 0,
        envelope,
      })
      continue
    }
    const record = {
      kind: 'offered' as const,
      ordinal: point.ordinal,
      offeredAtMs: point.offeredAtMs,
      cohort: point.offeredAtMs < 120000 ? 'warmup' : 'steady',
      envelope,
    }
    tips.set(grant.streamId, { sequence: fields.sequence, id })
    if (!faults) {
      options.onVerifiedOffer?.(checked.event, point.offeredAtMs)
      yield track(record)
      continue
    }
    const invalid = chooseInvalid.below(100) < faults.invalidSignaturePercent
    const duplicate = chooseDuplicate.below(100) < faults.duplicatePercent
    if (injection?.kind === 'withhold-predecessor') {
      if (pending) throw Error('OVERLAPPING_WITHHELD_PREDECESSORS')
      pending = {
        ...record,
        generatedAtMs: record.offeredAtMs,
        offeredAtMs: record.offeredAtMs + injection.releaseAfterMs,
        injection: 'RELEASE_WITHHELD',
      }
      continue
    }
    if (invalid && !injection) {
      const broken = { ...envelope, signature: '0x' + '00'.repeat(65) }
      const result = await verifyEnvelope(broken, manifest)
      if (
        result.valid ||
        result.reason !== 'INVALID_SIGNATURE' ||
        result.authenticAuthorized
      )
        throw Error('INVALID_SIGNATURE_FIXTURE_FAILED')
      yield track({
        ...record,
        envelope: broken,
        injection: 'INVALID_SIGNATURE',
      })
      continue
    }
    yield track(
      injection?.kind === 'max-size'
        ? { ...record, injection: 'MAX_PAYLOAD' }
        : record,
    )
    if (injection?.kind === 'authorized-conflict') {
      const divergent = payload.slice()
      divergent[0] = divergent[0]! ^ 1
      const otherId = hashEvent(manifest.domain, {
        ...fields,
        payloadHash: hashPayload(divergent),
      })
      const other = {
        ...envelope,
        payload: bytesToHex(divergent),
        expectedEventId: otherId,
        signature: await accounts[point.producerIndex]!.sign({ hash: otherId }),
      }
      const result = await verifyEnvelope(other, manifest)
      if (
        !result.valid ||
        result.event.eventId === id ||
        result.event.laneId !== checked.event.laneId
      )
        throw Error('AUTHENTIC_CONFLICT_FIXTURE_FAILED')
      yield track({
        ...record,
        envelope: other,
        injection: 'AUTHORIZED_CONFLICT',
      })
    }
    if (duplicate) yield track({ ...record, injection: 'DUPLICATE' })
  }
  if (options.boundary) {
    yield {
      kind: 'preload-complete' as const,
      preloaded: count,
      preloadedRowsSha256: hash.digest('hex'),
    }
    return
  }
  yield {
    kind: 'complete' as const,
    offered: count,
    offeredRowsSha256: hash.digest('hex'),
  }
}
