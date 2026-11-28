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
} from '@blobbus/protocol'
import {
  offered,
  payloadBytes,
  type CoreRow,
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
  yield {
    kind: 'manifest' as const,
    source: 'SYNTHETIC_OFFERED',
    scenario: row.id,
    version,
    seed,
    content,
    offeredHorizonMs: horizonMs,
    signingDomain: 'public-test-fixture',
    application,
    manifestSha256: manifest.digest,
    schemaFileUtf8: schema.toString('utf8'),
  }
  const tips = new Map<string, { sequence: bigint; id: typeof zero }>(),
    hash = createHash('sha256')
  let count = 0
  for (const point of offered(row, seed, horizonMs, version)) {
    const grant = lanes[point.producerIndex]![point.laneIndex]!,
      tip = tips.get(grant.streamId)
    const payload = payloadBytes(
      version,
      row.id,
      seed,
      point.ordinal,
      point.payloadBytes,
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
    const record = {
      kind: 'offered' as const,
      ordinal: point.ordinal,
      offeredAtMs: point.offeredAtMs,
      cohort: point.offeredAtMs < 120000 ? 'warmup' : 'steady',
      envelope,
    }
    hash.update(JSON.stringify(record) + '\n')
    count++
    tips.set(grant.streamId, { sequence: fields.sequence, id })
    yield record
  }
  yield {
    kind: 'complete' as const,
    offered: count,
    offeredRowsSha256: hash.digest('hex'),
  }
}
