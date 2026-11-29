// Replay one published synthetic job from captured EL/CL observations without a database or RPC.
import assert from 'node:assert/strict'
import console from 'node:console'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { gunzipSync } from 'node:zlib'
import { decodeEventLog, formatTransaction, keccak256, recoverTransactionAddress, serializeTransaction } from 'viem'
import { publicationEvents } from '@blobbus/chain'
import { readApplication } from '@blobbus/config/files'
import { retrievePublication } from '../dist/retrieve.js'

async function replay(configuration, file, application) {
  const read = (name) => JSON.parse(readFileSync(join(configuration, name)))
  const profile = read('profile.json')
  const manifest = readApplication(join(configuration, 'application.json'),
    profile.application.sha256, join(configuration, 'schemas'))
  const deployment = read('deployment.json')
  const data = JSON.parse(gunzipSync(readFileSync(file), { maxOutputLength: 2 * 1024 * 1024 }))
  assert.equal(data.format, 'blobbus-private-electra-observation-v1')
  assert.equal(data.genesisHash, deployment.genesisHash)
  assert.equal(data.genesisHash, application.genesisHash)
  assert.equal(BigInt(data.chainId), manifest.domain.chainId)
  assert.equal(BigInt(application.chainId), manifest.domain.chainId)
  assert.equal(application.registry, manifest.domain.verifyingContract)
  assert.equal(application.deploymentTx, deployment.deploymentTx)
  const { receipt, block, finalizedHeaders, transaction } = data
  const tx = formatTransaction(transaction)
  assert.equal(tx.type, 'eip4844')
  assert.equal(BigInt(tx.chainId), manifest.domain.chainId)
  const signed = serializeTransaction({ ...tx, data: tx.input }, tx)
  assert.equal(keccak256(signed), transaction.hash)
  const signer = (await recoverTransactionAddress({ serializedTransaction: signed })).toLowerCase()
  const { occurrence, settlement, consumer } = application
  assert.equal(signer, occurrence.publisher)
  assert.equal(receipt.from, signer)
  assert.equal(receipt.to, manifest.domain.verifyingContract)
  assert.equal(receipt.status, '0x1')
  assert.equal(receipt.transactionHash, tx.hash)
  assert.equal(receipt.blockHash, block.hash)
  assert.equal(receipt.blockNumber, block.number)
  assert.equal(block.hash, occurrence.blockHash)
  assert.equal(BigInt(block.number).toString(), occurrence.blockNumber)
  assert.equal(tx.hash, occurrence.transactionHash)
  assert.equal(finalizedHeaders[0].hash, block.hash)
  for (const [i, header] of finalizedHeaders.entries()) {
    assert.equal(BigInt(header.number), BigInt(block.number) + BigInt(i))
    if (i) assert.equal(header.parentHash, finalizedHeaders[i - 1].hash)
    if (BigInt(header.number) === BigInt(occurrence.finalityAnchor.blockNumber))
      assert.equal(header.hash, occurrence.finalityAnchor.blockHash)
  }
  const logs = receipt.logs.filter((log) => BigInt(log.logIndex) === BigInt(occurrence.logIndex))
  assert.equal(logs.length, 1)
  const [log] = logs
  assert.equal(log.removed, false)
  assert.equal(log.address, receipt.to)
  for (const field of ['blockHash', 'blockNumber', 'transactionHash', 'transactionIndex'])
    assert.equal(log[field], receipt[field])
  const { eventName, args } = decodeEventLog({ abi: publicationEvents, topics: log.topics, data: log.data })
  assert.equal(eventName, 'BlobBatchPublished')
  assert.equal(args.publisher.toLowerCase(), signer)
  const pub = { transport: 'BLOB', actor: signer, advertised: args, txHash: tx.hash,
    txIndex: BigInt(receipt.transactionIndex), blockNumber: BigInt(block.number), blockHash: block.hash }
  const rpc = async (method, params) => {
    if (method === 'eth_getTransactionByHash') {
      assert.deepEqual(params, [tx.hash])
      return transaction
    }
    assert.equal(method, 'eth_getBlockByHash')
    assert.deepEqual(params, [block.hash, true])
    return block
  }
  const beacon = new Map([
    ['/eth/v1/beacon/genesis', { data: { genesis_time: data.genesisTime } }],
    ['/eth/v1/config/spec', { data: { SECONDS_PER_SLOT: data.secondsPerSlot } }],
    ['/eth/v2/beacon/blocks/' + data.slot, { version: 'electra', data: { message: { slot: data.slot, body: {
      execution_payload: { block_hash: data.payloadBlockHash }, blob_kzg_commitments: data.commitments,
    } } } }],
    [`/eth/v1/beacon/blob_sidecars/${data.slot}?indices=${data.sidecar.index}`, { data: [data.sidecar] }],
  ])
  const batch = await retrievePublication(pub, manifest, rpc, async (path) => {
    assert.ok(beacon.has(path), 'missing captured Beacon response')
    return beacon.get(path)
  })
  assert.equal(batch.availability, 'AVAILABLE')
  assert.equal(batch.structure, 'VALID')
  assert.equal(batch.records.length, 1)
  assert.equal(application.reader.batchStatus, 'VALID')
  assert.equal(keccak256(batch.bytes), application.reader.batchHash)
  assert.equal(batch.proof.versionedHash, application.reader.announcedVersionedHash)
  const [{ raw, result }] = batch.records
  assert.equal(result.valid, true)
  assert.equal(result.event.eventId, application.eventId)
  assert.equal(consumer.eventId, application.eventId)
  assert.equal(consumer.localCursor, raw.sequence.toString())
  assert.equal(consumer.remoteCursor, consumer.localCursor)
  assert.equal(consumer.ackState, 'ACKNOWLEDGED')
  assert.equal(consumer.jobState, 'CREATED')
  assert.equal(application.outboxState, 'ADMITTED')
  assert.equal(occurrence.chainState, 'FINALIZED')
  assert.equal(occurrence.availability, 'AVAILABLE')
  assert.equal(occurrence.recordIndex, 0)
  const execution = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)
  const blob = BigInt(receipt.blobGasUsed) * BigInt(receipt.blobGasPrice)
  assert.equal(settlement.transactionHash, tx.hash)
  assert.equal(settlement.eventId, application.eventId)
  assert.equal(settlement.state, 'SETTLED')
  assert.equal(settlement.resolution, 'FINAL_SUCCESS')
  assert.equal(settlement.executionWei, execution.toString())
  assert.equal(settlement.blobWei, blob.toString())
  assert.equal(settlement.finalizedWei, (execution + blob).toString())
  assert.equal(settlement.reservedWei, '0')
  return { eventId: application.eventId, laneId: result.event.laneId, producer: raw.producer,
    sequence: raw.sequence.toString(), payer: signer, transactionHash: tx.hash, blockNumber: occurrence.blockNumber,
    observedFinalizedBlock: BigInt(finalizedHeaders.at(-1).number).toString(), blobBytes: batch.blob.length,
    batchBytes: batch.bytes.length, batchHash: keccak256(batch.bytes), versionedHash: batch.proof.versionedHash,
    localCommitId: consumer.localCommitId, finalizedWei: settlement.finalizedWei }
}

const [configuration, observation, result] = process.argv.slice(2)
console.log(JSON.stringify(await replay(configuration, observation, JSON.parse(readFileSync(result))), null, 2))
