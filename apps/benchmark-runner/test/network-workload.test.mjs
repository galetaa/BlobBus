import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { prepareNetworkWorkload } from '../dist/network-workload.js'
import { loadApplicationManifest, verifyEnvelope } from '@blobbus/config'

test('frozen W6 workload rebinds public fixture signatures and preserves duplicates, invalid signatures, conflicts and withheld predecessor chronology', async () => {
  const result = await prepareNetworkWorkload('W6-duplicates-1', 2001, '31337', '0x' + '12'.repeat(20))
  assert.equal(result.provenance.offers, 2004)
  assert.equal(result.provenance.uniqueEvents, 1984)
  assert.deepEqual(result.provenance.mutations, { INVALID_SIGNATURE: 28, DUPLICATE: 20, AUTHORIZED_CONFLICT: 1, MAX_PAYLOAD: 1, RELEASE_WITHHELD: 1 })
  assert.equal(result.provenance.sourceOfferedRowsSha256, 'a9725e12f1b59bfb01738a5b8ca62c66c15e56701af56cfffa06a6fdfbaf6692')
  const manifest = loadApplicationManifest(result.applicationBytes, result.applicationSha256, new Map([['BenchmarkOctets.v1.json', Buffer.from(result.schema)]]))
  let invalid = 0
  const verified = new Map()
  for (const request of result.workload.events) {
    const v = await verifyEnvelope(request.envelope, manifest)
    if (request.injection === 'INVALID_SIGNATURE') { assert.equal(v.valid, false); assert.equal(v.reason, 'INVALID_SIGNATURE'); invalid++ }
    else { assert.equal(v.valid, true); assert.equal(v.event.eventId, request.envelope.expectedEventId) }
    verified.set(request.envelope.expectedEventId, request)
  }
  assert.equal(invalid, 28)
  const released = result.workload.events.find(v => v.injection === 'RELEASE_WITHHELD')
  assert.ok(result.workload.events.some(v => v.envelope.previousEventId === released.envelope.expectedEventId && v.offerAtMs < released.offerAtMs))
  const conflict = result.workload.events.find(v => v.injection === 'AUTHORIZED_CONFLICT')
  assert.ok(result.workload.events.some(v => v.envelope.producer === conflict.envelope.producer && v.envelope.streamId === conflict.envelope.streamId &&
    v.envelope.sequence === conflict.envelope.sequence && v.envelope.expectedEventId !== conflict.envelope.expectedEventId))
  assert.equal((result.workload.events.find(v => v.injection === 'MAX_PAYLOAD').envelope.payload.length - 2) / 2, 8192)
  for (const request of result.workload.events) {
    if (request.envelope.sequence !== '1') assert.ok(verified.has(request.envelope.previousEventId))
  }
  await assert.rejects(prepareNetworkWorkload('W6-duplicates-1', 2001, '1', '0x' + '12'.repeat(20)), /INVALID_PRIVATE/)
  await assert.rejects(prepareNetworkWorkload('W6-duplicates-1', 1001, '31337', '0x' + '12'.repeat(20)), /INVALID_PRIVATE/)
})
