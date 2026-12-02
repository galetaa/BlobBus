import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope } from '@blobbus/config'
import { formatApiKey } from '@blobbus/config/api-key'
import { IncrementalNetworkComparisonAdapter } from '../dist/benchmark-network-comparison-adapter.js'
const { structuredClone } = globalThis
const hash = value => '0x' + createHash('sha256').update(String(value)).digest('hex')
const hex = value => '0x' + value.toString(16)
const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const envelope = JSON.parse(readFileSync(new URL('event.json', fixtures)))
const manifest = readApplication(fileURLToPath(new URL('application.json', fixtures)), readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(), fileURLToPath(new URL('../../../packages/config/schemas/', import.meta.url)))
const record = await verifyEnvelope(envelope, manifest)
assert(record.valid)
const payer = '0x' + '2'.repeat(40), code = '0x60006000f3', session = 's'.repeat(43)
const { keccak256 } = createRequire(new URL('../../../packages/chain/package.json', import.meta.url))('viem')

// HTTP/RPC contract fixture only: these blocks and receipts are deliberately
// constructed for cursor/reorg tests, not claimed as EL/CL measurements.
test('incremental observation exceeds2048receipts, scans each new block once, resumes after nonfinal reorg, and rejects finalized history changes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bb-incremental-network-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const state = { head: 4, finalized: 2, elFinalized: null, branch: 0, badFinalized: false, rotateOnReceipt: false, scans: [], receipts: 0, readerCalls: 0 }
  const blockHash = n => hash(`block/${n}/${n >= 3 ? state.branch : state.badFinalized && n === 2 ? 'corrupt' : 0}`)
  const transaction = (block, index) => ({ hash: hash(`transaction/${block}/${index}`), from: payer,
    to: manifest.domain.verifyingContract, nonce: hex((block - 2) * 1200 + index), type: index % 2 ? '0x3' : '0x2' })
  const transactions = new Map([2, 3].flatMap(block => Array.from({ length: 1200 }, (_, index) => [transaction(block, index).hash, { block, index }])))
  const body = (number, full = false) => ({ number: hex(number), hash: blockHash(number), parentHash: number ? blockHash(number - 1) : hash('zero'), gasLimit: '0xf4240', baseFeePerGas: '0x1',
    transactions: [2, 3].includes(number) ? Array.from({ length: 1200 }, (_, index) => full ? transaction(number, index) : transaction(number, index).hash) : [] })
  const serve = async handler => {
    const server = createServer(async (request, response) => {
      try { const reply = await handler(request); response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body ?? reply)) }
      catch (error) { response.writeHead(500).end(JSON.stringify({ fixtureFailure: error.message })) }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
    return `http://127.0.0.1:${server.address().port}`
  }
  const el = await serve(async request => {
    let bytes = ''; for await (const chunk of request) bytes += chunk
    const q = JSON.parse(bytes), [a, full] = q.params
    let result
    switch (q.method) {
      case 'eth_chainId': result = '0x7a69'; break
      case 'eth_blockNumber': result = hex(state.head); break
      case 'eth_getCode': result = code; break
      case 'eth_getBlockByNumber': {
        const number = a === 'latest' ? state.head : a === 'finalized' ? state.elFinalized ?? state.finalized : Number(BigInt(a))
        if (full) state.scans.push(number)
        result = body(number, full); break
      }
      case 'eth_getTransactionCount': result = hex(2400); break
      case 'eth_getBalance': result = hex(1000000000000); break
      case 'eth_estimateGas': result = '0x5208'; break
      case 'eth_feeHistory': result = { oldestBlock: hex(state.head), baseFeePerBlobGas: ['0x1', '0x1'] }; break
      case 'eth_getTransactionReceipt': {
        const item = transactions.get(a); assert(item); state.receipts++
        if (state.rotateOnReceipt && item.block === 3) { state.branch++; state.rotateOnReceipt = false }
        result = { transactionHash: a, blockHash: blockHash(item.block), blockNumber: hex(item.block), status: item.index === 1 ? '0x0' : '0x1',
          gasUsed: '0x64', effectiveGasPrice: '0x2', ...(item.index % 2 ? { blobGasUsed: '0x20000', blobGasPrice: '0x1' } : {}) }; break
      }
      default: assert.fail('unexpected RPC ' + q.method)
    }
    return { jsonrpc: '2.0', id: q.id, result }
  })
  const cl = await serve(async () => ({ version: 'electra', execution_optimistic: false,
    data: { message: { body: { execution_payload: { block_number: String(state.finalized), block_hash: blockHash(state.finalized) } } } } }))
  const key = formatApiKey(randomUUID(), Buffer.alloc(32, 7)), controlKey = 'd'.repeat(64)
  const limits = { totalBudgetWei: '1000000000000', maxFeePerGas: '2', maxPriorityFeePerGas: '1', maxFeePerBlobGas: '1', maxGasLimit: '1000000' }
  const publisher = await serve(async request => {
    assert.equal(request.headers.authorization, 'Bearer ' + controlKey)
    assert.equal(request.headers['x-bb-session'], session)
    assert(request.url.startsWith('/v1/control/sender-budget'))
    const paid = state.finalized >= 3 ? 157766400 : 78883200
    return { appId: manifest.appId, budget: { appId: manifest.appId, version: 1, payer, reservedWei: '0', finalizedWei: String(paid),
      remainingWei: String(1000000000000 - paid), overcommitted: false, limits, deployment: { ...limits }, ledgerRevision: '1' } }
  })
  const reader = await serve(async request => {
    assert.equal(request.headers.authorization, 'Bearer ' + key); state.readerCalls++
    if (!request.url.includes(record.event.eventId)) return { status: 404, body: { error: { code: 'NOT_FOUND' } } }
    const { payload, signature, expectedEventId, ...metadata } = envelope
    void signature; void expectedEventId
    return { eventId: record.event.eventId, laneId: record.event.laneId, metadata, payloadHash: keccak256(payload), verification: 'VALID',
      validationRevision: '1', verifierVersion: 'fixture', manifestVersion: 1, reasonCodes: [], occurrences: [{ publicationId: randomUUID(), recordIndex: 0,
        transport: 'CALLDATA', transactionHash: transaction(2, 0).hash, blockHash: blockHash(2), blockNumber: '2', logIndex: 0,
        chainState: 'FINALIZED', availability: 'AVAILABLE', publisher: payer, observedAt: new Date().toISOString() }], occurrencesTruncated: false,
      contentAvailable: true, schemaResult: 'VALID', authorizationResult: 'AUTHORIZED', signatureEvidence: [], signatureEvidenceCount: '0', signatureEvidenceTruncated: false,
      readyForDelivery: true, blockingReasons: [], firstSeenAt: new Date().toISOString(), updatedAt: new Date().toISOString(), requestId: 'fixture' }
  })
  const write = (name, value) => { const path = join(directory, name); writeFileSync(path, value, { mode: 0o600 }); return path }
  const deployment = JSON.stringify({ chainId: '31337', genesisHash: blockHash(0), registryAddress: manifest.domain.verifyingContract,
    firstScanBlock: '1', deploymentBlockNumber: '1', deploymentBlockHash: blockHash(1), runtimeBytecodeHash: keccak256(code), activeFork: 'electra', wrapper: 'EIP-4844 v0' })
  const env = { id: 'private-cursor-fixture', label: 'HTTP contract fixture', source: 'LOCAL_EL_CL', enabled: true, allowSpend: true,
    publisherOrigin: publisher, readerOrigin: reader, publisherCredentialFile: write('publisher-key', key), readerCredentialFile: write('reader-key', key),
    publisherControlCredentialFile: write('control-key', controlKey), deploymentManifestFile: write('deployment', deployment), deploymentManifestSha256: createHash('sha256').update(deployment).digest('hex'),
    elUrlFile: write('el', el), clUrlFile: write('cl', cl), rpcSourceId: 'local-contract-fixture', consensusGenesisValidatorsRoot: hash('cl-root'),
    policyDigest: 'a'.repeat(64), payer, maxBudgetWei: limits.totalBudgetWei, releaseCommit: 'b'.repeat(40), dedicatedPayer: true,
    pollIntervalMs: 1000, drainTimeoutMs: 600000, maxScanBlocks: 4096, workloads: [] }
  const adapter = new IncrementalNetworkComparisonAdapter(env, manifest, { scenario: 'W2-20-256' }, 1)
  const baseline = { firstBlock: '1', firstNonce: '0', finalizedWei: '0', ceilingWei: limits.totalBudgetWei }
  state.elFinalized = 3
  await assert.rejects(adapter.observeIncremental(session, baseline, [], null), { code: 'NETWORK_HEAD_CHANGED' })
  assert.deepEqual(state.scans, [], 'unequal EL/CL finality heights are retried without committing a delta')
  state.elFinalized = null
  const snapshot = { budget: { payer, limits, finalizedWei: '0', reservedWei: '0', remainingWei: limits.totalBudgetWei } }
  const prepared = await adapter.prepareEvent(envelope, snapshot)
  assert.equal(prepared.eventId, record.event.eventId)
  assert.equal(prepared.valid, true)
  assert(BigInt(prepared.upperEstimateWei) > 0n)
  const invalid = { ...envelope, signature: '0x' + '00'.repeat(65) }
  await assert.rejects(adapter.prepareEvent(invalid, snapshot), { code: 'NETWORK_WORKLOAD_INVALID' })
  const adverse = new IncrementalNetworkComparisonAdapter(env, manifest, { scenario: 'W6-duplicates-1' })
  const invalidPrepared = await adverse.prepareEvent(invalid, snapshot)
  assert.equal(invalidPrepared.valid, false)
  assert.equal(invalidPrepared.authenticAuthorized, false)
  assert.equal(invalidPrepared.upperEstimateWei, '0')
  let checkpoint = null, receipts = []
  for (let n = 1; n <= 4; n++) {
    const sample = await adapter.observeIncremental(session, baseline, [], checkpoint)
    assert.equal(sample.scanCaughtUp, n === 4)
    checkpoint = sample.checkpoint; receipts.push(...sample.receiptsDelta)
  }
  assert.equal(receipts.length, 2400)
  assert.deepEqual(state.scans, [1, 2, 3, 4])
  assert.equal(receipts.filter(r => r.state === 'FINALIZED').length, 1200)
  assert.equal(receipts.filter(r => !r.success).length, 2)
  const count = state.receipts
  const repeat = await adapter.observeIncremental(session, baseline, [], checkpoint)
  assert.equal(repeat.receiptsDelta.length, 0)
  assert.equal(state.receipts, count)
  assert.deepEqual(state.scans, [1, 2, 3, 4])
  const resumed = new IncrementalNetworkComparisonAdapter(env, manifest, { scenario: 'W2-20-256' }, 1)
  state.branch = 1
  state.rotateOnReceipt = true
  const durableCursor = structuredClone(checkpoint)
  await assert.rejects(resumed.observeIncremental(session, baseline, [], checkpoint), { code: 'NETWORK_HEAD_CHANGED' })
  assert.deepEqual(checkpoint, durableCursor, 'mid-poll nonfinal reorg must not advance the caller checkpoint')
  const reorg = await resumed.observeIncremental(session, baseline, [], checkpoint)
  assert.equal(reorg.orphanedFromBlock, '3')
  assert.equal(reorg.receiptsDelta.length, 1200)
  assert.equal(reorg.receiptsDelta[0].blockHash, blockHash(3))
  checkpoint = reorg.checkpoint
  const next = await resumed.observeIncremental(session, baseline, [record.event.eventId], checkpoint)
  assert.equal(next.observations[0].finalized, true)
  assert.equal(state.readerCalls, 1)
  checkpoint = next.checkpoint
  state.finalized = 4
  const final = await resumed.observeIncremental(session, baseline, [], checkpoint)
  assert.equal(final.finalizedThrough.number, '4')
  assert.equal(final.checkpoint.recent.length, 1)
  await assert.rejects(resumed.observeIncremental(session, baseline, Array.from({ length: 257 }, (_, i) => hash(i)), final.checkpoint), { code: 'NETWORK_OBSERVATION_PAGE_INVALID' })
  const corrupted = structuredClone(final.checkpoint); corrupted.firstNonce = '1'
  await assert.rejects(resumed.observeIncremental(session, baseline, [], corrupted), { code: 'NETWORK_OBSERVATION_CURSOR_MISMATCH' })
  state.branch++
  await assert.rejects(resumed.observeIncremental(session, baseline, [], final.checkpoint), { code: 'NETWORK_FINALITY_MISMATCH' })
  await assert.rejects(resumed.observe(), { code: 'NETWORK_INCREMENTAL_OBSERVATION_REQUIRED' })
})
