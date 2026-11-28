import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { once } from 'node:events'
import { URL } from 'node:url'
import { Buffer } from 'node:buffer'
import { damageFixture } from '../../../packages/archive/test/corrupt-fixture.mjs'
export async function controlledRetention(t, origin, baseline, reader) {
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  let refusals = 0,
    corrupt
  const proxy = createServer(async (req, res) => {
    try {
      if (
        req.method !== 'GET' ||
        !req.url.startsWith('/eth/') ||
        req.url.includes('..')
      ) {
        res.writeHead(400).end()
        return
      }
      if (req.url.startsWith('/eth/v1/beacon/blob_sidecars/')) {
        refusals++
        res.writeHead(410).end()
        return
      }
      const response = await globalThis.fetch(origin + req.url, {
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(15000),
      })
      res.writeHead(response.status, { 'content-type': 'application/json' })
      if (response.body)
        Readable.fromWeb(response.body)
          .on('error', () => res.destroy())
          .pipe(res)
      else res.end()
    } catch {
      res.destroy()
    }
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => new Promise((done) => proxy.close(done)))
  const damage = await damageFixture(t, baseline)
  return {
    base: 'http://127.0.0.1:' + proxy.address().port,
    async check() {
      if (corrupt) return
      const {
        rows: [bad],
      } = await reader.query(
        `SELECT p.id AS publication, o.reason, pc.availability, o.generation,o.quarantine_id,encode(o.observed_sha256,'hex') AS corrupted_sha256,
        (SELECT count(*) FROM reader.event_occurrences WHERE publication_id=p.id) records
        FROM reader.retrieval_observations o JOIN reader.publications p ON p.id=o.publication_id
        JOIN reader.publication_contents pc ON pc.publication_id=p.id
        WHERE p.tx_hash=$1 AND o.reason='ARCHIVE_CORRUPT'`,
        [Buffer.from(damage.txHash, 'hex')],
      )
      if (!bad) return
      assert.equal(bad.records, '0')
      assert.match(bad.quarantine_id, /^[a-f0-9-]{36}$/)
      assert.match(bad.corrupted_sha256, /^[a-f0-9]{64}$/)
      assert.equal(bad.availability, 'CORRUPT')
      corrupt = bad
      await damage.restore()
    },
    async evidence() {
      assert(refusals > 0 && corrupt)
      const { rows: observations } = await reader.query(
        `SELECT encode(p.tx_hash,'hex') tx_hash,o.generation,o.source_order,o.source_id,o.outcome,o.reason,encode(o.observed_sha256,'hex') AS observed_sha256
        FROM reader.retrieval_observations o JOIN reader.publications p ON p.id=o.publication_id
        ORDER BY p.tx_hash,o.generation,o.source_order`,
      )
      for (const p of baseline.publications) {
        const attempts = observations.filter((o) => o.tx_hash === p.tx_hash)
        assert(
          attempts.some(
            (o) =>
              o.source_order === 0 &&
              o.source_id === 'a2-independent' &&
              o.outcome === 'UNAVAILABLE',
          ),
        )
        assert(
          attempts.some(
            (o) =>
              o.source_order === 1 &&
              o.source_id === 'archive/s3' &&
              o.outcome === 'AVAILABLE',
          ),
        )
      }
      return { sidecarHttp410: refusals, corrupt, observations }
    },
  }
}
