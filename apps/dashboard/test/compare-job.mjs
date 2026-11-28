// Match the UI command and both isolated recovery runs against the network receipt.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { readerEvent } from '@blobbus/config/reader-view'
const read = async (file) => JSON.parse(await readFile(file, 'utf8'))
const [mode, file] = process.argv.slice(2)
assert(
  file && ['capture', 'verify'].includes(mode),
  'use capture|verify <report.json>',
)
async function capture() {
  const dir = process.env.BB_DEVNET_DIR
  const [origin, publisher, first, second, view] = await Promise.all(
    [
      'ui-draft.json',
      'publisher-dispatch.json',
      'consumer-job.json',
      'consumer-job-ui.json',
      'job-reader-view.json',
    ].map((name) => read(join(dir, name))),
  )
  const rpc = async (method, params) => {
    const response = await globalThis.fetch(process.env.M0_EL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    assert(response.ok)
    const json = await response.json()
    assert(json.result && !json.error, method)
    return json.result
  }
  const raw = await rpc('eth_getTransactionReceipt', [publisher.txHash])
  const receipt = Object.fromEntries(
    [
      'status',
      'transactionHash',
      'blockHash',
      'blockNumber',
      'gasUsed',
      'effectiveGasPrice',
      'blobGasUsed',
      'blobGasPrice',
      'from',
      'to',
      'type',
    ].map((key) => [key, raw[key]]),
  )
  const block = await rpc('eth_getBlockByNumber', [raw.blockNumber, false])
  const finalized = await rpc('eth_getBlockByNumber', ['finalized', false])
  const genesis = await rpc('eth_getBlockByNumber', ['0x0', false])
  const chain = {
    id: await rpc('eth_chainId', []),
    genesis: genesis.hash,
    canonicalHash: block.hash,
    finalizedHash: finalized.hash,
    finalizedNumber: finalized.number,
  }
  return { origin, publisher, receipt, chain, consumers: [first, second], view }
}
function verify({ origin, publisher: p, receipt: r, chain, consumers, view }) {
  assert.equal(chain.genesis, p.genesis)
  assert.equal(BigInt(chain.id).toString(), p.chainId)
  assert.equal(chain.canonicalHash, r.blockHash)
  assert.match(chain.finalizedHash, /^0x[0-9a-f]{64}$/)
  assert(BigInt(chain.finalizedNumber) >= BigInt(r.blockNumber))
  assert.equal(origin.outboxState, 'PENDING_SIGNATURE')
  assert.equal(origin.manifestDigest, p.applicationDigest)
  assert.equal(origin.eventId, p.eventId)
  assert.equal(r.transactionHash, p.txHash)
  assert.equal(r.blockHash, p.blockHash)
  assert.equal(BigInt(r.blockNumber).toString(), p.blockNumber)
  assert.equal(r.status, '0x1')
  assert.equal(r.type, '0x3')
  assert.equal(r.to.toLowerCase(), p.registry.toLowerCase())
  assert.equal(p.queueState, 'SETTLED')
  assert.equal(p.finality, 'FINALIZED')
  assert.equal(p.transport, 'BLOB')
  for (const [rpc, stored] of [
    [r.gasUsed, p.gasUsed],
    [r.effectiveGasPrice, p.gasPrice],
    [r.blobGasUsed, p.blobGasUsed],
    [r.blobGasPrice, p.blobGasPrice],
  ])
    assert.equal(BigInt(rpc).toString(), stored)
  assert.equal(
    BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) +
      BigInt(r.blobGasUsed) * BigInt(r.blobGasPrice),
    BigInt(p.actualWei),
  )
  assert(p.observations.some((o) => o.outcome === 'UNKNOWN'))
  assert.deepEqual(
    p.ledger.map((e) => e.kind),
    ['RESERVE', 'RELEASE', 'ACTUAL'],
  )
  assert.equal(p.ledger[0].amount_wei, p.ledger[1].amount_wei)
  assert.equal(p.ledger[2].amount_wei, p.actualWei)
  const event = readerEvent.parse(view.event)
  assert.equal(view.draftId, origin.draftId)
  assert.equal(event.eventId, origin.eventId)
  assert.equal(event.payloadHash, origin.payloadHash)
  assert.equal(event.metadata.chainId, p.chainId)
  assert.equal(event.metadata.registry, p.registry.toLowerCase())
  assert.equal(event.metadata.sequence, '1')
  assert.equal(event.verification, 'VALID')
  assert.equal(event.readyForDelivery, true)
  assert.deepEqual(event.blockingReasons, [])
  assert.equal(event.signatureEvidenceCount, '1')
  assert.equal(event.signatureEvidence[0].cryptoResult, 'VALID')
  assert.equal(event.occurrences.length, 1)
  const [occ] = event.occurrences
  assert.equal(occ.transactionHash, p.txHash)
  assert.equal(occ.blockHash, p.blockHash)
  assert.equal(occ.blockNumber, p.blockNumber)
  assert.equal(occ.publisher, r.from.toLowerCase())
  assert.equal(occ.chainState, 'FINALIZED')
  assert.equal(occ.availability, 'AVAILABLE')
  assert(BigInt(occ.finalityAnchor.blockNumber) >= BigInt(p.blockNumber))
  assert.equal(consumers.length, 2)
  assert.notEqual(consumers[0].subscriptionId, consumers[1].subscriptionId)
  for (const run of consumers) {
    assert.deepEqual(run.origin, origin)
    assert.equal(run.genesis, p.genesis)
    assert.equal(run.registry, p.registry)
    assert.equal(run.events.length, 1)
    const [row] = run.events
    assert.equal('0x' + row.event_id, p.eventId)
    assert.equal('0x' + row.tx_hash, p.txHash)
    assert.equal('0x' + row.block_hash, p.blockHash)
    assert.equal(row.block_number, p.blockNumber)
    assert.equal(row.transport, occ.transport)
    assert.equal(row.record_index, occ.recordIndex)
    assert.equal(row.lane_id, event.laneId)
    assert.equal(row.sequence, '1')
    assert.match(row.commitment, /^0x[0-9a-f]{96}$/)
    assert.equal(row.delivery_id, run.recoveredAck)
    assert(run.consumerProcessCount >= 2)
    assert.deepEqual(run.cursors, [
      { lane_id: row.lane_id, sequence: '1', tip: row.event_id },
    ])
    assert.deepEqual(run.jobs, [
      [
        origin.jobId,
        origin.executorId,
        'CREATED',
        origin.taskDigest,
        origin.requestedUnits,
        null,
        null,
        null,
        null,
        null,
      ],
    ])
  }
  assert.notEqual(
    consumers[0].events[0].local_commit_id,
    consumers[1].events[0].local_commit_id,
  )
  assert.equal(consumers[1].events[0].local_commit_id, view.consumerCommit)
}
const report = mode === 'capture' ? await capture() : await read(file)
verify(report)
if (mode === 'capture')
  await writeFile(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
process.stdout.write(
  'Verified draft, finalized transaction, receipt cost, two consumer commits and reader UI.\n',
)
