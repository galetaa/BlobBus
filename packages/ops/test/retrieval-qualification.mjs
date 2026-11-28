// The sidecar outage is confined to the test reader's loopback Beacon endpoint.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { URL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export async function withholdSidecars(chain, directory, commanded) {
  const beacon = new URL((await readFile(chain.beaconUrlFile, 'utf8')).trim())
  assert.equal(beacon.hostname, '127.0.0.1')
  let open = false,
    withheld = 0
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' || !req.url.startsWith('/eth/')) {
        res.writeHead(404).end()
        return
      }
      if (
        !open &&
        req.url.startsWith('/eth/v1/beacon/blob_sidecars/') &&
        !(open = await commanded())
      ) {
        withheld++
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end('{"data":[]}')
        return
      }
      const response = await globalThis.fetch(beacon.origin + req.url, {
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(10000),
      })
      res.writeHead(response.status, {
        'content-type':
          response.headers.get('content-type') ?? 'application/json',
      })
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  chain.beaconUrlFile = join(directory, 'qualified-beacon.url')
  await writeFile(
    chain.beaconUrlFile,
    'http://127.0.0.1:' + server.address().port,
    { flag: 'wx', mode: 0o600 },
  )
  return {
    withheld: () => withheld,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}

export async function recoverPrivateBlob(origin, cookie, csrf, gate) {
  const headers = { cookie }
  for (let i = 0; i < 120; i++) {
    const issues = await globalThis.fetch(origin + '/bff/v1/retrieval-issues', {
      headers,
    })
    assert.equal(issues.status, 200)
    const issue = (await issues.json()).items.find(
      (p) =>
        p.transport === 'BLOB' &&
        p.availability === 'UNAVAILABLE' &&
        p.reason === 'SIDECAR_UNAVAILABLE',
    )
    if (!issue) {
      await delay(1000)
      continue
    }
    const url = '/bff/v1/publications/' + issue.publicationId
    const before = await (
      await globalThis.fetch(origin + url, { headers })
    ).json()
    assert.equal(before.verifiedKzg, undefined)
    const missing = before.observations.find(
      (o) => o.reason === 'SIDECAR_UNAVAILABLE',
    )
    assert.ok(missing)
    const request = {
      method: 'POST',
      headers: {
        cookie,
        origin,
        'content-type': 'application/json',
        'x-csrf-token': csrf,
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        reason: 'Восстановление из Lighthouse после недоступности sidecar',
        source: 'network',
      }),
    }
    const reply = await globalThis.fetch(
      origin + url + '/retrieval-retries',
      request,
    )
    assert.equal(reply.status, 202, await reply.clone().text())
    const queued = await reply.json()
    for (let j = 0; j < 180; j++) {
      const op = await (
        await globalThis.fetch(origin + queued.statusUrl, { headers })
      ).json()
      if (op.finishedAt) {
        assert.equal(op.status, 'SUCCEEDED', JSON.stringify(op))
        assert.equal(op.result.outcome, 'RETRIEVED')
        const current = await (
          await globalThis.fetch(origin + url, { headers })
        ).json()
        assert.equal(current.batchStatus, 'VALID')
        assert.equal(
          current.verifiedKzg.versionedHash,
          current.announcedVersionedHash,
        )
        assert.ok(
          current.observations.some(
            (o) => o.outcome === 'AVAILABLE' && o.generation === op.generation,
          ),
        )
        assert.ok(
          current.observations.some(
            (o) =>
              o.generation === missing.generation &&
              o.reason === missing.reason,
          ),
        )
        const duplicate = await globalThis.fetch(
          origin + url + '/retrieval-retries',
          request,
        )
        assert.equal(duplicate.status, 200)
        assert.deepEqual(await duplicate.json(), op)
        return {
          withheldSidecarRequests: gate.withheld(),
          before,
          operation: op,
          after: current,
        }
      }
      await delay(500)
    }
    assert.fail('Timed out waiting for signed blob recovery')
  }
  assert.fail('Expected a temporarily unavailable private blob')
}
