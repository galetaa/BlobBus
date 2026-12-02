import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DisposableNetworkFaultController, inspectNetworkFaultConfiguration, verifyPreFinalReorg } from '../dist/benchmark-network-faults.js'
const { fetch, structuredClone } = globalThis
const hash = digit => '0x' + digit.repeat(64)
async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

test('real local proxy forwards a lost send once, blocks outages, preserves original clock on resume and detects evidence tamper', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-network-fault-'))
  let forwarded = 0, sends = 0, archived = 0, now = Date.parse('2026-01-01T00:00:00Z')
  const start = now, runId = randomUUID()
  const upstream = createServer(async (request, response) => {
    if (request.method === 'POST') {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      forwarded++
      if (body.method === 'eth_sendRawTransaction') sends++
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_sendRawTransaction' ? hash('a') : '0x1' }))
    } else { archived++; response.end('actual upstream archive bytes') }
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  let controller
  try {
    const origin = `http://127.0.0.1:${upstream.address().port}`
    const el = join(directory, 'el-url'), cl = join(directory, 'cl-url'), archive = join(directory, 'archive-url')
    for (const path of [el, cl, archive]) await writeFile(path, origin)
    const executable = '/bin/true', executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex')
    const config = { version: 'bb1-local-network-faults-v1', scope: 'LOCAL_DISPOSABLE_RESEARCH', isolated: true, disposable: true,
      scenario: 'W7-outages', chainId: '31337', genesisHash: hash('1'), consensusGenesisValidatorsRoot: hash('2'),
      elUpstreamFile: el, clUpstreamFile: cl, archiveUpstreamFile: archive,
      elProxyPort: await freePort(), archiveProxyPort: await freePort(), reorg: { executable, executableSha256, args: [], timeoutMs: 1000 } }
    controller = await DisposableNetworkFaultController.open(config, join(directory, 'evidence'), { now: () => now })
    const rpc = method => fetch(controller.elProxyOrigin, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: method === 'eth_sendRawTransaction' ? ['0x1234'] : [] }) })
    await controller.activate(runId, new Date(start).toISOString())
    assert.equal((await rpc('eth_chainId')).status, 200)
    now = start + 240000
    assert.equal((await rpc('eth_chainId')).status, 503)
    assert.equal(forwarded, 1)
    now = start + 300000
    assert.equal((await rpc('eth_chainId')).status, 200)
    now = start + 480000
    await assert.rejects(rpc('eth_sendRawTransaction'))
    assert.equal(sends, 1, 'upstream executed the send despite the absent response')
    now = start + 510000
    assert.equal((await rpc('eth_sendRawTransaction')).status, 200)
    assert.equal(sends, 2)
    now = start + 720000
    assert.equal((await fetch(controller.archiveProxyOrigin + '/bucket/object')).status, 503)
    assert.equal(archived, 0)
    now = start + 840000
    assert.equal(await (await fetch(controller.archiveProxyOrigin + '/bucket/object')).text(), 'actual upstream archive bytes')
    assert.equal(archived, 1)
    const evidence = await controller.evidence()
    assert.equal(evidence.verified, false, 'fixture clock never qualifies an observed network run')
    const dropped = evidence.observations.find(v => v.evidence?.kind === 'SEND_RESPONSE_DROPPED')
    assert.equal(dropped.evidence.upstreamAccepted, true)
    assert.equal(dropped.evidence.forwarded, true)
    assert.equal(dropped.evidence.transactionHash, hash('a'))
    assert.equal(JSON.stringify(evidence).includes('0x1234'), false, 'raw signed bytes are not journaled')
    await controller.close(); controller = undefined
    now = start + 1000000
    controller = await DisposableNetworkFaultController.open(config, join(directory, 'evidence'), { now: () => now })
    await controller.activate(runId, new Date(start).toISOString())
    const resumed = await controller.evidence()
    assert.ok(resumed.observations.some(v => v.evidence?.kind === 'REORG_SCHEDULE_MISSED'))
    await assert.rejects(controller.activate(runId, new Date(now).toISOString()), /RUN_CHANGED/)
    await controller.close(); controller = undefined
    const db = new DatabaseSync(join(directory, 'evidence/fault-evidence.sqlite'))
    db.exec("UPDATE observations SET value='{}' WHERE id=1"); db.close()
    await assert.rejects(DisposableNetworkFaultController.open(config, join(directory, 'evidence'), { now: () => now }), /CHECKSUM_MISMATCH/)
    await assert.rejects(inspectNetworkFaultConfiguration({ ...config, chainId: '1' }))
    await assert.rejects(inspectNetworkFaultConfiguration({ ...config, reorg: { ...config.reorg, executableSha256: '0'.repeat(64) } }), /PIN_MISMATCH/)
  } finally {
    await controller?.close()
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() })
    await rm(directory, { recursive: true, force: true })
  }
})

test('reorg proof requires a changed nonfinal block, unchanged parent and preserved EL/CL finality', () => {
  const block = (number, digit, parent) => ({ number: '0x' + number.toString(16), hash: hash(digit), parentHash: hash(parent) })
  const before = { head: block(10, 'a', '9'), finalized: block(4, '4', '3'), consensusFinalizedHash: hash('4') }
  const after = { head: block(11, 'c', 'b'), finalized: block(5, '5', '4'), consensusFinalizedHash: hash('5') }
  const proof = { before, after, oldHeight: block(10, 'b', '9'), oldParent: block(9, '9', '8'), oldFinalized: block(4, '4', '3') }
  assert.equal(verifyPreFinalReorg(proof), true)
  const changedFinality = structuredClone(proof); changedFinality.oldFinalized.hash = hash('f')
  assert.throws(() => verifyPreFinalReorg(changedFinality), /NOT_PROVED/)
  const unchanged = structuredClone(proof); unchanged.oldHeight.hash = before.head.hash
  assert.throws(() => verifyPreFinalReorg(unchanged), /NOT_PROVED/)
  const deeper = structuredClone(proof); deeper.oldParent.hash = hash('e')
  assert.throws(() => verifyPreFinalReorg(deeper), /NOT_PROVED/)
  const finalized = structuredClone(proof); finalized.before.finalized = before.head
  assert.throws(() => verifyPreFinalReorg(finalized), /NOT_PROVED/)
})
