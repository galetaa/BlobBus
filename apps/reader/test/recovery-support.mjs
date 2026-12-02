// A deterministic RPC fixture; it is never reported as a real Ethereum deployment.
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, bytesToHex, keccak256, numberToHex } from 'viem'
import { verifyEnvelope } from '@blobbus/config'
import { hashCheckpoint, reencodeDecodedBatch } from '@blobbus/protocol'
import { publicationAbi, publicationEvents, checkpointAbi } from '@blobbus/chain'
import { HeaderScanner, provisionReader } from '../dist/scanner.js'
import { verifyNext } from '../dist/verifier-store.js'
import { projectNext } from '../dist/projections.js'
import { evaluateCheckpoints } from '../dist/checkpoints.js'
import { signFixture } from '../../demo-producer/test/a2-fixture.mjs'

export const fixtureHash = n => '0x' + BigInt(n).toString(16).padStart(64, '0')
export const fixtureRuntimeBytecodeHash = keccak256('0x6000')
export async function recoveryPrefixFixture(owner, db, manifest, events, skipInitialBatch = false) {
  const verified = await Promise.all(events.map(async input => {
    const value = await verifyEnvelope(input, manifest)
    assert(value.valid)
    return value.event
  }))
  const contextId = await provisionReader(owner, manifest, '1'), actor = '0x' + '24'.repeat(20)
  const bytes = bytesToHex(reencodeDecodedBatch({ ...verified[0].context, records: verified.map(value => value.record) }))
  const last = verified.at(-1), cp = { appId: manifest.appId, producer: last.record.producer, producerEpoch: last.record.producerEpoch,
    streamId: last.record.streamId, lastSequence: last.record.sequence, lastEventId: last.eventId, issuedAtMs: 1700000010000n }
  const checkpointId = hashCheckpoint(manifest.domain, cp), signature = await signFixture(cp.producer, checkpointId)
  const logs = [], transactions = new Map()
  function add(height, topics, data, input) {
    const transactionHash = fixtureHash(1000 + height)
    const log = { blockNumber: numberToHex(height), blockHash: fixtureHash(height), logIndex: '0x0', transactionIndex: '0x0', transactionHash,
      address: manifest.domain.verifyingContract, topics, data, removed: false }
    logs.push(log)
    transactions.set(transactionHash, { log, tx: { from: actor, to: manifest.domain.verifyingContract, hash: transactionHash, input,
      blockHash: log.blockHash, blockNumber: log.blockNumber, transactionIndex: '0x0' } })
  }
  add(1, encodeEventTopics({ abi: publicationEvents, eventName: 'CalldataBatchPublished',
    args: { appId: manifest.appId, batchHash: keccak256(bytes), publisher: actor } }),
  encodeAbiParameters([{ type: 'uint16' }, { type: 'uint32' }, { type: 'uint32' }], [1, (bytes.length - 2) / 2, events.length]),
  encodeFunctionData({ abi: publicationAbi, functionName: 'publishCalldata', args: [manifest.appId, 1, events.length, bytes] }))
  add(2, encodeEventTopics({ abi: publicationEvents, eventName: 'CheckpointPublished',
    args: { checkpointId, appId: manifest.appId, producer: cp.producer } }),
  encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'bytes32' }, { type: 'uint64' }, { type: 'address' }],
    [cp.streamId, cp.producerEpoch, cp.lastSequence, cp.lastEventId, cp.issuedAtMs, actor]),
  encodeFunctionData({ abi: checkpointAbi, functionName: 'publishCheckpoint', args: [cp, signature] }))
  let skipBatch = skipInitialBatch
  async function rpc(method, parameters) {
    if (method === 'eth_chainId') return numberToHex(manifest.domain.chainId)
    if (method === 'eth_getBlockByNumber') {
      const number = ['latest', 'finalized'].includes(parameters[0]) ? 2 : Number(BigInt(parameters[0]))
      return { hash: fixtureHash(number), number: numberToHex(number), parentHash: fixtureHash(Math.max(0, number - 1)), timestamp: numberToHex(number + 1),
        transactions: logs.filter(log => log.blockNumber === numberToHex(number)).map(log => log.transactionHash) }
    }
    if (method === 'eth_getLogs') {
      const filter = parameters[0]
      return logs.filter(log => (!skipBatch || log.blockNumber !== '0x1') && BigInt(log.blockNumber) >= BigInt(filter.fromBlock) && BigInt(log.blockNumber) <= BigInt(filter.toBlock) &&
        filter.topics.every((topic, index) => topic === null || (Array.isArray(topic) ? topic : [topic]).includes(log.topics[index])))
    }
    const entry = transactions.get(parameters[0])
    if (method === 'eth_getTransactionReceipt') return entry ? { ...entry.log, from: actor, to: manifest.domain.verifyingContract, status: '0x1', logs: [entry.log] } : null
    if (method === 'eth_getTransactionByHash') return entry?.tx ?? null
    throw new Error('UNEXPECTED_FIXTURE_RPC')
  }
  const scanner = new HeaderScanner(db, contextId, manifest, rpc, 'recovery-fixture')
  await scanner.scan()
  for (let i = 0; i < 8; i++) {
    const result = await verifyNext(db, contextId, manifest, rpc, async () => { throw new Error('UNEXPECTED_BEACON_RETRIEVAL') }, 'recovery-fixture')
    if (result.state === 'IDLE') break
    assert(['VALID', 'CHECKPOINT_VERIFIED'].includes(result.state), JSON.stringify(result))
  }
  while (await projectNext(db, contextId)) { /* Real durable projection worker. */ }
  await evaluateCheckpoints(db, contextId)
  const result = await db.query('SELECT evidence_state FROM reader.checkpoint_status WHERE context_id=$1', [contextId])
  assert.equal(result.rows[0].evidence_state, skipInitialBatch ? 'FINALIZED_UNRESOLVED' : 'SATISFIED')
  return { contextId, checkpointId, laneId: last.laneId, rpc, logs, scanner, includeAllLogs() { skipBatch = false },
    source: { rpc, sourceId: 'deterministic-recovery-fixture', async beacon(path) {
      assert.equal(path, '/eth/v2/beacon/blocks/finalized')
      return { version: 'electra', execution_optimistic: false, finalized: true,
        data: { message: { body: { execution_payload: { block_number: '2', block_hash: fixtureHash(2) } } } } }
    } } }
}
