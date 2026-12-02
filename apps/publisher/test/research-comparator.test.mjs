// PostgreSQL + production transaction construction regression. RPC observations
// are explicit fixtures; this is not EL/CL or paid network qualification.
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { URL } from 'node:url'
import { hexToBytes, numberToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import pg from 'pg'
import { loadApplicationManifest, sha256Hex } from '@blobbus/config'
import { hashEvent, hashPayload } from '@blobbus/protocol'
import { prepareElectraKzg } from '@blobbus/chain'
import { migrateStore } from '@blobbus/db/migrations'
import { AdmissionStore } from '../dist/admission.js'
import { ArrivalObserver } from '../dist/arrival-observer.js'
import { DispatchStore } from '../dist/dispatch-store.js'
import { dispatchTick } from '../dist/dispatch-worker.js'
import { admissionPolicy, defaultPolicy, provisionContext } from '../dist/policy.js'
import { claimSender, provisionSender } from '../dist/sender-account.js'
import { ResearchComparator, loadResearchComparator, researchComparatorProfile, researchPresets } from '../dist/research-comparator.js'
import { checkSignedIntent } from './tick-signed-intent.mjs'

const root = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const original = JSON.parse(readFileSync(new URL('application.json', root)))
const fixture = JSON.parse(readFileSync(new URL('event.json', root)))
const schemas = new Map(original.schemas.map(ref => [ref.file, readFileSync(new URL('../../../packages/config/schemas/' + ref.file, import.meta.url))]))
const hex32 = n => numberToHex(n, { size: 32 })
const signer = privateKeyToAccount(hex32(1)), payer = privateKeyToAccount(hex32(999))

test('ordinary worker needs no optional research environment variables', () => {
  assert.equal(loadResearchComparator(() => { throw Error('MISSING_CONFIGURATION') }, {}, {}, () => undefined), undefined)
  assert.throws(() => loadResearchComparator(() => { throw Error('MISSING_CONFIGURATION') }, {}, {}, name => name.endsWith('ENABLE') ? 'local-disposable-only' : undefined), /RESEARCH_PROFILE_INCOMPLETE/)
})

test('all eight isolated policies use durable admission, common budget/nonce, real signing and valid KZG', async t => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), pool = new pg.Pool({ user: 'bb_test_publisher' })
  t.after(() => Promise.all([owner.end(), pool.end()]))
  await migrateStore(owner, 'publisher')
  prepareElectraKzg()
  for (const [index, preset] of researchPresets.entries()) {
    await t.test(preset, async st => {
      const raw = Buffer.from(JSON.stringify({ ...original, chainId: String(60000 + index) }))
      const manifest = loadApplicationManifest(raw, sha256Hex(raw), schemas)
      const config = admissionPolicy(manifest, { ...defaultPolicy, scheduler: { algorithm: 'blobbus_v1', weights: {} } })
      const ctx = await provisionContext(owner, manifest, config, '0')
      const admission = new AdmissionStore(pool, ctx, manifest, config)
      let previous = hex32(0)
      const admitted = [], offered = preset === 'calldata_batched_v1' ? 181 : 4
      for (let n = 1; n <= offered; n++) {
        const e = { ...fixture, chainId: String(manifest.domain.chainId), previousEventId: previous, sequence: String(n) }
        const eventId = hashEvent(manifest.domain, { ...e, sequence: BigInt(n), producerEpoch: BigInt(e.producerEpoch), createdAtMs: BigInt(e.createdAtMs), payloadHash: hashPayload(hexToBytes(e.payload)) })
        assert.equal((await admission.admit({ ...e, expectedEventId: eventId, signature: await signer.sign({ hash: eventId }) })).result, 'ACCEPTED')
        admitted.push(eventId)
        previous = eventId
      }
      const account = await provisionSender(owner, ctx, payer.address.toLowerCase(), '0', '1000000000000000000')
      const lease = await claimSender(pool, account, randomUUID(), 60000)
      assert(lease)
      const store = new DispatchStore(pool, ctx, manifest, config.digest)
      const profile = researchComparatorProfile.parse({ version: 'bb1-network-comparator-v1', scope: 'LOCAL_DISPOSABLE_RESEARCH', source: 'LOCAL_EL_CL',
        isolated: true, disposable: true, allowSpend: true, runId: randomUUID(), preset,
        chainId: String(manifest.domain.chainId), genesisHash: hex32(11), manifestDigest: manifest.digest,
        // This test directly injects the comparator into dispatchTick. The
        // operator-file startup path separately checks the full network build.
        policyDigest: config.digest, runtimeSha256: 'c'.repeat(64), payer: payer.address.toLowerCase() })
      const controller = new ResearchComparator(profile, sha256Hex(Buffer.from(JSON.stringify(profile))))
      if (preset === 'calldata_batched_v1') {
        const delayedUntil = Date.now() + 60000
        await owner.query('UPDATE publisher.queue_items SET not_before=$2 WHERE context_id=$1 AND sequence=2', [ctx, new Date(delayedUntil)])
        const before = await controller.select(store, lease, new Date(delayedUntil - 1), {})
        assert.deepEqual(before.ids, admitted.slice(0, 1), 'eligible 1 / delayed 2 / eligible 3 must stop at 1')
        const eligible = await controller.select(store, lease, new Date(delayedUntil), {})
        assert.deepEqual(eligible.ids, admitted.slice(0, 180), 'expiry exposes the continuous prefix beyond the old 128-row cap')
        assert.equal(eligible.evidence.reason, 'CAPACITY')
        assert.equal(eligible.evidence.encodedBytes, 224 + 180 * 704)
        await owner.query("UPDATE publisher.queue_items SET state='BLOCKED',not_before=clock_timestamp() WHERE context_id=$1 AND sequence=2", [ctx])
        assert.deepEqual((await controller.select(store, lease, new Date(), {})).ids, admitted.slice(0, 1), 'non-QUEUED middle record also closes the lane')
        await owner.query("UPDATE publisher.queue_items SET state='QUEUED' WHERE context_id=$1 AND sequence=2", [ctx])
        await owner.query('UPDATE publisher.queue_items SET admission_size=1 WHERE context_id=$1 AND sequence=1', [ctx])
        await assert.rejects(controller.select(store, lease, new Date(), {}), /INVALID_QUEUE_HEAD/)
        await owner.query('UPDATE publisher.queue_items SET admission_size=704 WHERE context_id=$1 AND sequence=1', [ctx])
      }
      const header = { number: '0x1', hash: hex32(101), gasLimit: '0x1c9c380', baseFeePerGas: '0x1' }
      const rpc = async method => {
        switch (method) {
          case 'eth_chainId': return numberToHex(manifest.domain.chainId)
          case 'eth_getBlockByNumber': return header
          case 'eth_blockNumber': return header.number
          case 'eth_estimateGas': return '0x186a0'
          case 'eth_getBalance': return '0x100000000000'
          case 'eth_feeHistory': return { oldestBlock: '0x1', baseFeePerBlobGas: ['0x1', '0x1'] }
          case 'eth_getTransactionCount': return '0x0'
          default: throw Error('unexpected fixture RPC ' + method)
        }
      }
      const observer = new ArrivalObserver(pool, ctx)
      await observer.connect()
      st.after(() => observer.close())
      const network = { researchComparison: controller, fairWeights: {}, adaptive: { observer, globalCap: config.policy.globalCap },
        payer: payer.address.toLowerCase(), sourceId: 'test-fixture-not-network', rpc, checkDeployment: async () => {},
        fees: { maxFeePerGas: 4n, maxPriorityFeePerGas: 1n, maxFeePerBlobGas: 4n, maxGasLimit: 30000000n, gasMarginBps: 12000n },
        sign: async digest => payer.sign({ hash: digest }) }
      if (preset === 'amfs_adapt_v1') {
        const waiting = await dispatchTick(store, lease, network)
        assert.equal(waiting.state, 'WAIT')
        const saved = (await owner.query("SELECT decision->'score' AS score FROM publisher.scheduler_waits WHERE context_id=$1 ORDER BY id DESC LIMIT 1", [ctx])).rows[0].score
        assert(saved.round > 0)
        assert.equal(saved.weights.reduce((a, v) => a + BigInt(v), 0n), 1000000000n)
        network.researchComparison = new ResearchComparator(profile, controller.sha256)
      }
      // Explicit fixture clock advancement, never used in real workload runs.
      await owner.query("UPDATE publisher.queue_items SET accepted_at=clock_timestamp()-interval '61 seconds',deadline_at=clock_timestamp()-interval '1 second' WHERE context_id=$1", [ctx])
      const selected = await dispatchTick(store, lease, network)
      assert.equal(selected.state, 'PREPARED')
      const row = (await owner.query('SELECT b.message_count,b.transport,b.decision FROM publisher.batches b JOIN publisher.nonce_families f ON f.batch_id=b.id WHERE f.id=$1', [selected.familyId])).rows[0]
      assert.equal(row.decision.algorithm, preset)
      assert.equal(row.decision.researchComparison.profileSha256, controller.sha256)
      assert.equal(row.message_count, preset === 'calldata_immediate_v1' ? 1 : preset === 'calldata_batched_v1' ? 180 : 4)
      if (['calldata_immediate_v1', 'calldata_batched_v1'].includes(preset)) assert.equal(row.transport, 'CALLDATA')
      if (['blob_full_timeout_v1', 'bam_like_v1', 'amfs_adapt_v1'].includes(preset)) assert.equal(row.transport, 'BLOB')
      const normal = { ...network }; delete normal.researchComparison
      await assert.rejects(dispatchTick(store, lease, normal), /RESEARCH_CONTEXT_REQUIRES_BOUND_WORKER/)
      await assert.rejects(dispatchTick(store, lease, { ...network, researchComparison: new ResearchComparator({ ...profile, runId: randomUUID() }, 'f'.repeat(64)) }), /RESEARCH_CONTEXT_ALREADY_BOUND/)
      assert.equal((await dispatchTick(store, lease, network)).state, 'SIGNED')
      const signed = await checkSignedIntent(owner, selected.familyId, payer.address)
      assert.equal(signed.transport, row.transport)
      const money = (await owner.query('SELECT reserved_wei,finalized_wei FROM publisher.sender_budgets WHERE context_id=$1 AND account_id=$2', [ctx, account])).rows[0]
      assert(BigInt(money.reserved_wei) > 0n)
      assert.equal(money.finalized_wei, '0')
    })
  }
})
