import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  deriveLaneId,
  hashEvent,
  hashPayload,
} from '../../../packages/protocol/dist/index.js'
import { manifest, envelope } from '../../demo-producer/test/support.mjs'

export async function checkEventSearchLimits({
  db,
  ctx,
  read,
  list,
  evidence,
}) {
  const hex = (s) => Buffer.from(s.slice(2), 'hex')
  const streamId = '0x' + 'e1'.repeat(32)
  const fields = {
    ...envelope,
    streamId,
    producerEpoch: BigInt(envelope.producerEpoch),
    createdAtMs: BigInt(envelope.createdAtMs),
    sequence: 1n,
    payloadHash: hashPayload(hex(envelope.payload)),
  }
  const laneId = deriveLaneId(manifest.domain, fields)
  const lane = (
    await db.query(
      'INSERT INTO reader.lanes(context_id,lane_id,producer,producer_epoch,stream_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [
        ctx,
        hex(laneId),
        hex(fields.producer),
        fields.producerEpoch,
        hex(streamId),
      ],
    )
  ).rows[0].id
  const rows = 100001
  let previous = envelope.previousEventId
  for (let start = 1; start <= rows; start += 2048) {
    const ids = [],
      parents = []
    const end = Math.min(rows, start + 2047)
    for (let n = start; n <= end; n++) {
      const id = hashEvent(manifest.domain, {
        ...fields,
        sequence: BigInt(n),
        previousEventId: previous,
      })
      ids.push(hex(id))
      parents.push(hex(previous))
      previous = id
    }
    await db.query(
      `INSERT INTO reader.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
      SELECT $1,id,$2,$3::bigint+ordinality-1,parent,$4,$5,$6,$7,$8,$9 FROM unnest($10::bytea[],$11::bytea[]) WITH ORDINALITY r(id,parent,ordinality)`,
      [
        ctx,
        lane,
        start,
        hex(fields.schemaId),
        fields.eventType,
        fields.createdAtMs,
        fields.serviceClass,
        hex(fields.payloadHash),
        hex(envelope.payload),
        ids,
        parents,
      ],
    )
  }
  const start = performance.now()
  const broad = await list({ streamId })
  const elapsed = Math.round(performance.now() - start)
  const code = (await broad.json()).error.code
  assert.equal(broad.status, 422)
  assert.equal(code, 'FILTER_TOO_BROAD')
  const exactStart = performance.now()
  const maximum = await read({ streamId, sequenceTo: '100000', limit: '500' })
  const exactElapsedMs = Math.round(performance.now() - exactStart)
  assert.equal(maximum.totalMatched, '100000')
  assert.equal(maximum.items.length, 500)
  assert(maximum.hasMore)
  const mutable = (
    await db.query(
      'SELECT metadata FROM reader.api_snapshot_rows WHERE snapshot_id=$1 AND ordinal=1',
      [maximum.snapshot.id],
    )
  ).rows[0].metadata
  assert.equal(mutable.eventId, maximum.items[0].eventId)
  assert(
    !Object.hasOwn(mutable, 'payload') &&
      !Object.hasOwn(mutable, 'streamId') &&
      !Object.hasOwn(mutable, 'sequence'),
  )
  const narrowed = await read({ streamId, sequenceFrom: '99502', limit: '500' })
  assert.equal(narrowed.totalMatched, '500')
  assert.equal(narrowed.items.length, 500)
  assert.equal(narrowed.items[0].sequence, '99502')
  assert.equal(narrowed.items.at(-1).eventId, previous)
  if (evidence)
    await writeFile(
      join(evidence, 'event-search-limits.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER',
          checkedAt: new Date().toISOString(),
          eventRows: rows,
          metadataState: 'UNVERIFIED',
          broadStatus: broad.status,
          broadCode: code,
          broadElapsedMs: elapsed,
          maximumRows: maximum.totalMatched,
          maximumPageSize: maximum.items.length,
          exactElapsedMs,
          narrowedRows: narrowed.totalMatched,
          lastEventId: previous,
        },
        null,
        2,
      ) + '\n',
    )
}
