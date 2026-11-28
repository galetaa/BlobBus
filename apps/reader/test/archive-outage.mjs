// Two independent loopback listeners model separate unavailable S3 endpoints.
// Only the test harness sees these endpoints and the private devnet directory.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
export async function interruptBlobSources(t, scan, file) {
  const original = scan.BB_ARCHIVE_CONFIG_FILE
  const config = JSON.parse(readFileSync(original, 'utf8')),
    counts = [0, 0]
  for (const [index, variable] of [
    'BB_ARCHIVE_CONFIG_FILE',
    'BB_ARCHIVE_SECONDARY_CONFIG_FILE',
  ].entries()) {
    const proxy = createServer((_req, res) => {
      counts[index]++
      res
        .writeHead(503, { 'Content-Type': 'application/xml' })
        .end('<Error><Code>ServiceUnavailable</Code></Error>')
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    t.after(() => new Promise((resolve) => proxy.close(resolve)))
    scan[variable] = file(
      'outage-' + index,
      JSON.stringify({
        ...config,
        endpoint: 'http://127.0.0.1:' + proxy.address().port,
      }),
    )
  }
  scan.BB_ARCHIVE_SECONDARY_CREDENTIAL_FILE = scan.BB_ARCHIVE_CREDENTIAL_FILE
  return {
    counts,
    restore() {
      scan.BB_ARCHIVE_CONFIG_FILE = original
    },
  }
}
export async function observeOutage({
  reader,
  ctx,
  api,
  bearer,
  baseline,
  consume,
  local,
  counts,
}) {
  const ready = (
    await reader.query(
      "SELECT count(*) n FROM reader.checkpoint_status WHERE context_id=$1 AND evidence_state='FINALIZED_UNRESOLVED' AND finalized AND verified_through=0",
      [ctx],
    )
  ).rows[0]
  if (Number(ready.n) !== baseline.checkpoints.length || counts.some((n) => !n))
    return
  const publications = (
    await reader.query(
      `SELECT encode(p.tx_hash,'hex') tx_hash,pc.availability,o.generation,o.source_order,o.source_id,o.outcome FROM reader.publications p
    JOIN reader.publication_contents pc ON pc.publication_id=p.id JOIN reader.retrieval_observations o ON o.publication_id=p.id
    WHERE p.context_id=$1 AND p.transport='BLOB' AND o.generation=(SELECT max(generation) FROM reader.retrieval_observations WHERE publication_id=p.id)
    ORDER BY p.id,o.source_order`,
      [ctx],
    )
  ).rows
  for (const p of baseline.publications) {
    const rows = publications.filter((r) => r.tx_hash === p.tx_hash)
    if (rows.length < 3) return
    assert.deepEqual(
      rows.map((r) => r.source_id),
      ['a2-independent', 'archive/s3', 'archive/secondary'],
    )
    assert(
      rows.every(
        (r) => r.outcome === 'UNAVAILABLE' && r.availability === 'UNAVAILABLE',
      ),
    )
  }
  const bounds = []
  for (const cp of baseline.checkpoints) {
    const response = await api.inject({
      url: '/v1/checkpoints/' + cp.checkpoint_id,
      headers: { authorization: 'Bearer ' + bearer },
    })
    assert.equal(response.statusCode, 200, response.body)
    const detail = response.json()
    assert.equal(detail.evidenceState, 'FINALIZED_UNRESOLVED')
    assert.equal(detail.chainState, 'FINALIZED')
    assert.equal(detail.verifiedThroughSequence, '0')
    assert.deepEqual(detail.missingPositionRanges, [
      { firstSequence: '1', lastSequence: cp.last_sequence },
    ])
    assert.equal(detail.missingPositionRangesTruncated, false)
    bounds.push({
      checkpointId: detail.checkpointId,
      laneId: detail.laneId,
      evidenceState: detail.evidenceState,
      verifiedThroughSequence: detail.verifiedThroughSequence,
      missingPositionRanges: detail.missingPositionRanges,
    })
  }
  const poll = await consume()
  assert.equal(poll.received, 0)
  const inbox = local.prepare('SELECT count(*) AS n FROM inbox').get().n
  assert.equal(inbox, 0)
  assert.equal(
    local.prepare('SELECT count(*) AS n FROM local_cursors').get().n,
    0,
  )
  return {
    bounds,
    publications,
    archiveHttp503: [...counts],
    received: poll.received,
    inbox,
  }
}
