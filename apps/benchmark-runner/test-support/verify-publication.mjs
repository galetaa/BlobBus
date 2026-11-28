import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { loadApplicationManifest, verifyEnvelope } from '@blobbus/config'
import { registryBatch } from '@blobbus/chain'
import { BATCH_OVERHEAD_BYTES, encodeBatch, packBlob } from '@blobbus/protocol'
import { hexToBytes } from 'viem'

async function rows(dir, file) {
  const content = gunzipSync(await readFile(join(dir, file)))
    .toString()
    .trim()
  return content ? content.split('\n').map((line) => JSON.parse(line)) : []
}
export async function verifyPublication(report, dir) {
  const [header, ...offers] = await rows(dir, 'cohort.jsonl.gz')
  const manifest = loadApplicationManifest(
    Buffer.from(JSON.stringify(header.application) + '\n'),
    header.manifestSha256,
    new Map([
      [header.application.schemas[0].file, Buffer.from(header.schemaFileUtf8)],
    ]),
  )
  const signed = new Map(),
    marginal = new Map()
  for (const { envelope } of offers.filter((r) => r.kind === 'offered')) {
    const check = await verifyEnvelope(envelope, manifest)
    assert.equal(check.valid, true)
    assert.equal(check.event.eventId, envelope.expectedEventId)
    marginal.set(
      check.event.eventId,
      encodeBatch(check.event.context, [check.event]).length -
        BATCH_OVERHEAD_BYTES,
    )
    signed.set(envelope.expectedEventId, check.event)
  }
  let checkedBatches = 0,
    blobTransactions = 0
  for (const p of report.policies) {
    const journal = await rows(dir, p.journal + '.jsonl.gz')
    const events = journal.filter((r) => r.kind === 'EVENT')
    const prepared = journal.filter((r) => r.kind === 'PREPARED')
    const submitted = new Set(
      journal.filter((r) => r.kind === 'RPC_ACCEPTED').map((r) => r.nonce),
    )
    const settled = new Set(
      journal.filter((r) => r.kind === 'FINALIZED').map((r) => r.nonce),
    )
    const allocation = new Map()
    for (const d of journal.filter(
      (r) => r.kind === 'DECISION' && r.action === 'PUBLISH',
    ))
      for (const part of d.service ?? []) allocation.set(part.eventId, part)
    const selected = new Set(prepared.flatMap((tx) => tx.eventIds))
    for (const t of ['BLOB', 'CALLDATA']) {
      const batches = prepared
        .filter((tx) => tx.transport === t)
        .map((tx) => {
          const records = tx.eventIds.map((id) => signed.get(id))
          const batch = registryBatch(records[0].context, records)
          assert.equal(batch.hash, tx.batchHash)
          const encoded = hexToBytes(batch.bytes)
          if (t === 'BLOB') {
            assert.equal(
              packBlob(encoded).length,
              p.publication.layout.physicalBytes,
            )
            blobTransactions++
          }
          checkedBatches++
          return {
            nonce: tx.nonce,
            encoded: encoded.length,
            n: records.length,
            payload: records.reduce(
              (n, r) => n + hexToBytes(r.record.payload).length,
              0,
            ),
          }
        })
      for (const [stage, nonces] of [
        ['rpcAccepted', submitted],
        ['finalized', settled],
      ]) {
        const included = batches.filter((b) => nonces.has(b.nonce))
        const lengths = included.map((b) => b.encoded)
        assert.deepEqual(p.publication[stage][t], {
          batches: included.length,
          records: included.reduce((n, b) => n + b.n, 0),
          encodedBytes: lengths.reduce((n, b) => n + b, 0),
          payloadBytes: included.reduce((n, b) => n + b.payload, 0),
          minEncodedBytes: lengths.length
            ? lengths.reduce((a, b) => Math.min(a, b))
            : null,
          maxEncodedBytes: lengths.length
            ? lengths.reduce((a, b) => Math.max(a, b))
            : null,
        })
      }
    }
    const actors = [...new Set(events.map((e) => e.producer))].sort()
    assert.deepEqual(
      p.publication.producers.map((p) => p.producer),
      actors,
    )
    for (const actor of p.publication.producers) {
      const offered = events.filter((e) => e.producer === actor.producer),
        chosen = offered.filter((e) => selected.has(e.id)),
        final = offered.filter((e) => e.finalized !== null)
      const bytes = (events) =>
        events.reduce((sum, e) => sum + marginal.get(e.id), 0)
      const byClass = (rows) =>
        Object.fromEntries(
          ['urgent', 'standard', 'bulk'].map((label, i) => [
            label,
            bytes(
              rows.filter(
                (e) => signed.get(e.id).record.serviceClass === i + 1,
              ),
            ),
          ]),
        )
      const drr = chosen.filter((e) => allocation.get(e.id)?.source === 'DRR')
      assert.deepEqual(actor, {
        producer: actor.producer,
        offered: offered.length,
        selected: chosen.length,
        selectedBytes: bytes(chosen),
        edfBytes: bytes(
          chosen.filter((e) => allocation.get(e.id)?.source === 'EDF'),
        ),
        drrBytes: bytes(drr),
        drrReservedBytes: bytes(
          drr.filter(
            (e) => allocation.get(e.id).selectionMode === 'DRR_RESERVED',
          ),
        ),
        drrRemainderBytes: bytes(
          drr.filter(
            (e) => allocation.get(e.id).selectionMode === 'DRR_REMAINDER',
          ),
        ),
        drrUnclassifiedBytes: bytes(
          drr.filter((e) => !allocation.get(e.id).selectionMode),
        ),
        selectedByClass: byClass(chosen),
        finalizedByClass: byClass(final),
        otherBytes: bytes(chosen.filter((e) => !allocation.has(e.id))),
        finalized: final.length,
        finalizedBytes: bytes(final),
      })
    }
  }
  return {
    verified: true,
    signedOffers: signed.size,
    checkedBatches,
    blobTransactions,
    policies: report.policies.length,
  }
}
