import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope } from '@blobbus/config'
import { hashPayload } from '@blobbus/protocol'
import { openConsumer, ConsumerStore } from '../dist/index.js'
export const root = new URL(
  '../../../fixtures/gpu-acceptance/',
  import.meta.url,
)
export const events = JSON.parse(readFileSync(new URL('events.json', root)))
export const expected = JSON.parse(readFileSync(new URL('expected.json', root)))
export const manifest = readApplication(
  fileURLToPath(new URL('application.json', root)),
  readFileSync(new URL('application.sha256', root), 'utf8').trim(),
  fileURLToPath(new URL('../../../packages/config/schemas/', import.meta.url)),
)
export const sub = 'f19650fc-cc72-4d61-9833-e4948b3e4485'
export const open = (path) =>
  new ConsumerStore(openConsumer(path), sub, manifest)
export async function delivery(event) {
  const r = await verifyEnvelope(event, manifest)
  if (!r.valid) throw Error(r.reason)
  const stamp = '2026-11-28T00:00:00.000Z'
  return {
    subscriptionId: sub,
    deliveryId: randomUUID(),
    leaseToken: randomBytes(32).toString('base64url'),
    eventId: r.event.eventId,
    laneId: r.event.laneId,
    payloadHash: hashPayload(Buffer.from(event.payload.slice(2), 'hex')),
    event,
    replayGeneration: 0,
    attemptNumber: 1,
    leaseExpiresAt: stamp,
    eligibility: {
      verifiedAt: stamp,
      validationRevision: '1',
      manifestVersion: manifest.manifestVersion,
      occurrence: {
        publicationId: randomUUID(),
        recordIndex: 0,
        transport: 'BLOB',
        transactionHash: '0x' + '10'.repeat(32),
        blockHash: '0x' + '20'.repeat(32),
        blockNumber: '1',
        logIndex: 0,
        chainState: 'FINALIZED',
        availability: 'AVAILABLE',
        publisher: event.registry,
        observedAt: stamp,
      },
    },
  }
}
