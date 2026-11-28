// Run only against a dedicated, newly provisioned BB-001 devnet and its deployment journal.
import assert from 'node:assert/strict'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { URL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createPublicClient,
  decodeEventLog,
  http,
  keccak256,
  hexToBytes,
  numberToHex,
  parseAbi,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  address,
  bytes32,
  hashEvent,
  hashPayload,
  unpackBlob,
} from '@blobbus/protocol'
import {
  loadApplicationManifest,
  verifyEnvelope,
  sha256Hex,
} from '@blobbus/config'
import {
  registryBatch,
  createElectraSidecar,
  estimateRegistryBatch,
  signRegistryTransaction,
  quoteIsFresh,
  priceTransports,
} from '../dist/index.js'

const events = parseAbi([
  'event CalldataBatchPublished(bytes32 indexed appId,bytes32 indexed batchHash,address indexed publisher,uint16 codecVersion,uint32 byteLength,uint32 messageCount)',
  'event BlobBatchPublished(bytes32 indexed appId,bytes32 indexed versionedHash,address indexed publisher,uint16 codecVersion,uint32 byteLength,uint32 messageCount,uint8 blobIndex)',
])
const json = (value) =>
  JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2)
function loopback(name) {
  const url = new URL(process.env[name])
  assert.equal(url.origin + '/', url.href)
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port)
  return url.origin
}
async function run() {
  const dir = process.env.BB_DEVNET_DIR
  assert(dir && (statSync(dir).mode & 0o077) === 0)
  const deployment = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  const payer = privateKeyToAccount(
    bytes32(readFileSync(join(dir, 'payer'), 'utf8').trim()),
  )
  const el = loopback('M0_EL'),
    cl = loopback('M0_CL')
  const client = createPublicClient({
    transport: http(el, {
      retryCount: 0,
      timeout: 10000,
      fetchOptions: { redirect: 'error' },
    }),
    pollingInterval: 750,
  })
  const rpc = (method, params) => client.request({ method, params })
  const genesis = (await client.getBlock({ blockNumber: 0n })).hash
  assert.equal(genesis, bytes32(deployment.genesisHash))
  assert.equal(genesis, process.env.BB_GENESIS_HASH)
  assert.equal(deployment.chainId, '4311928')
  const registry = address(deployment.registryAddress.toLowerCase())
  assert.equal(
    keccak256(await client.getCode({ address: registry })),
    deployment.runtimeBytecodeHash,
  )
  const creation = await client.getTransaction({
    hash: deployment.deploymentTx,
  })
  assert.equal(creation.from, payer.address.toLowerCase())
  assert.equal(creation.nonce, 0)
  const beacon = async (path) => {
    const response = await globalThis.fetch(cl + path, {
      redirect: 'error',
      signal: globalThis.AbortSignal.timeout(10000),
    })
    assert(response.ok)
    return response.json()
  }
  const head = await beacon('/eth/v2/beacon/blocks/head')
  assert.equal(head.version, 'electra')
  assert.equal(head.execution_optimistic, false)
  const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
  const rawApp = JSON.parse(readFileSync(new URL('application.json', fixtures)))
  const appBytes = Buffer.from(
    JSON.stringify({ ...rawApp, chainId: deployment.chainId, registry }),
  )
  const manifest = loadApplicationManifest(
    appBytes,
    sha256Hex(appBytes),
    new Map(
      rawApp.schemas.map((ref) => [
        ref.file,
        readFileSync(
          new URL('../../config/schemas/' + ref.file, import.meta.url),
        ),
      ]),
    ),
  )
  const e = {
    ...JSON.parse(readFileSync(new URL('event.json', fixtures))),
    registry,
    chainId: deployment.chainId,
  }
  const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0')) // Public Appendix C producer only.
  const id = hashEvent(manifest.domain, {
    ...e,
    producerEpoch: BigInt(e.producerEpoch),
    sequence: BigInt(e.sequence),
    createdAtMs: BigInt(e.createdAtMs),
    payloadHash: hashPayload(hexToBytes(e.payload)),
  })
  const verified = await verifyEnvelope(
    { ...e, expectedEventId: id, signature: await signer.sign({ hash: id }) },
    manifest,
  )
  assert(verified.valid)
  assert.notEqual(signer.address, payer.address)
  const batch = registryBatch(verified.event.context, [verified.event])
  const material = createElectraSidecar(batch, head.version)
  const budget = {
    totalBudget: 10n ** 17n,
    finalizedDebits: 0n,
    activeUpperReservations: 0n,
  }
  const policy = {
    maxFeePerGas: 5n * 10n ** 9n,
    maxPriorityFeePerGas: 10n ** 9n,
    maxFeePerBlobGas: 10n ** 9n,
    maxGasLimit: 1000000n,
    gasMarginBps: 12000n,
  }
  const db = new DatabaseSync(join(dir, 'bb024.sqlite'))
  const steps = []
  try {
    db.exec(`PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS prepared(nonce INTEGER PRIMARY KEY,genesis TEXT NOT NULL, batch_hash TEXT NOT NULL,payer TEXT NOT NULL,
      transport TEXT NOT NULL,hash TEXT NOT NULL,network_bytes TEXT NOT NULL,quote TEXT NOT NULL,reservation TEXT NOT NULL) STRICT`)
    for (const [i, transport] of ['CALLDATA', 'BLOB'].entries()) {
      const nonce = i + 1
      let saved = db.prepare('SELECT * FROM prepared WHERE nonce=?').get(nonce)
      if (!saved) {
        assert.equal(
          await client.getTransactionCount({
            address: payer.address,
            blockTag: 'latest',
          }),
          nonce,
        )
        assert.equal(
          await client.getTransactionCount({
            address: payer.address,
            blockTag: 'pending',
          }),
          nonce,
        )
        const observation = await estimateRegistryBatch(
          rpc,
          batch,
          material,
          address(payer.address.toLowerCase()),
          policy,
          budget,
        )
        const key = transport === 'BLOB' ? 'blob' : 'calldata'
        const cost = observation.prices[key],
          gas = observation[key]
        assert(cost.feasible && gas)
        const limited = priceTransports(
          { ...observation.quote, networkGasCap: gas.gasEstimate - 1n },
          { ...budget, balance: observation.balance },
          observation.calldata,
          observation.blob,
        )
        assert.equal(limited[key].reason, 'GAS_CAP')
        assert(await quoteIsFresh(rpc, observation.head))
        const signed = await signRegistryTransaction(
          batch,
          transport,
          material,
          {
            ...policy,
            nonce: BigInt(nonce),
            gasLimit: gas.gasLimit,
            maxFeePerBlobGas:
              transport === 'BLOB' ? policy.maxFeePerBlobGas : 0n,
          },
          address(payer.address.toLowerCase()),
          (digest) => payer.sign({ hash: digest }),
        )
        db.prepare(
          'INSERT INTO prepared VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(nonce) DO NOTHING',
        ).run(
          nonce,
          genesis,
          batch.hash,
          payer.address,
          transport,
          signed.hash,
          signed.networkBytes,
          json(observation),
          String(cost.upperWei),
        )
        saved = db.prepare('SELECT * FROM prepared WHERE nonce=?').get(nonce)
      }
      assert.equal(saved.genesis, genesis)
      assert.equal(saved.batch_hash, batch.hash)
      assert.equal(saved.payer, payer.address)
      assert.equal(saved.transport, transport)
      let receipt = await rpc('eth_getTransactionReceipt', [saved.hash])
      if (!receipt) {
        // A pending previous send can be observed. Only the identical retained bytes may be submitted.
        const pending = await rpc('eth_getTransactionByHash', [saved.hash])
        if (!pending) {
          assert.equal(
            await client.getTransactionCount({
              address: payer.address,
              blockTag: 'latest',
            }),
            nonce,
          )
          assert.equal(
            await client.sendRawTransaction({
              serializedTransaction: saved.network_bytes,
            }),
            saved.hash,
          )
        }
        await client.waitForTransactionReceipt({
          hash: saved.hash,
          timeout: 90000,
        })
        receipt = await rpc('eth_getTransactionReceipt', [saved.hash])
      }
      const block = await client.getBlock({
        blockNumber: BigInt(receipt.blockNumber),
      })
      assert.equal(block.hash, receipt.blockHash)
      assert.equal(receipt.status, '0x1')
      const logs = receipt.logs.filter((l) => l.address === registry)
      assert.equal(logs.length, 1)
      const event = decodeEventLog({ abi: events, ...logs[0], strict: true })
      assert.equal(
        event.args.publisher.toLowerCase(),
        payer.address.toLowerCase(),
      )
      assert.equal(event.args.appId, manifest.appId)
      assert.equal(event.args.codecVersion, 1)
      assert.equal(event.args.byteLength, batch.byteLength)
      assert.equal(event.args.messageCount, 1)
      const tx = await rpc('eth_getTransactionByHash', [saved.hash])
      assert.equal(tx.to, registry)
      assert.equal(tx.nonce, numberToHex(nonce))
      assert.equal(tx.value, '0x0')
      assert.equal(
        tx.input,
        transport === 'BLOB' ? batch.blobCalldata : batch.calldata,
      )
      let slot
      if (transport === 'BLOB') {
        assert.equal(tx.type, '0x3')
        assert.deepEqual(tx.blobVersionedHashes, [material.versionedHash])
        assert.equal(event.eventName, 'BlobBatchPublished')
        assert.equal(event.args.versionedHash, material.versionedHash)
        assert.equal(event.args.blobIndex, 0)
        assert.equal(BigInt(receipt.blobGasUsed), 131072n)
        const { data: g } = await beacon('/eth/v1/beacon/genesis'),
          { data: spec } = await beacon('/eth/v1/config/spec')
        slot =
          (block.timestamp - BigInt(g.genesis_time)) /
          BigInt(spec.SECONDS_PER_SLOT)
        let sidecar
        for (let attempt = 0; attempt < 12 && !sidecar; attempt++) {
          if (attempt) await delay(500)
          const { data } = await beacon('/eth/v1/beacon/blob_sidecars/' + slot)
          sidecar = data.find(
            (s) => s.kzg_commitment === material.sidecar.commitment,
          )
        }
        assert(sidecar)
        assert.equal(sidecar.kzg_proof, material.sidecar.proof)
        assert.equal(sidecar.blob, material.sidecar.blob)
        assert.equal(
          keccak256(unpackBlob(hexToBytes(sidecar.blob))),
          batch.hash,
        )
      } else {
        assert.equal(tx.type, '0x2')
        assert.equal(event.eventName, 'CalldataBatchPublished')
        assert.equal(event.args.batchHash, batch.hash)
      }
      const actual =
        BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) +
        BigInt(receipt.blobGasUsed ?? 0) * BigInt(receipt.blobGasPrice ?? 0)
      assert(actual <= BigInt(saved.reservation))
      // Retain upper reservation for either nonfinal receipt.
      budget.activeUpperReservations += BigInt(saved.reservation)
      steps.push({
        transport,
        nonce,
        hash: saved.hash,
        head: receipt.blockHash,
        blockNumber: BigInt(receipt.blockNumber),
        state: 'INCLUDED',
        gasUsed: BigInt(receipt.gasUsed),
        effectiveGasPrice: BigInt(receipt.effectiveGasPrice),
        blobGasUsed: BigInt(receipt.blobGasUsed ?? 0),
        blobGasPrice: BigInt(receipt.blobGasPrice ?? 0),
        provisionalActualWei: actual,
        upperWei: saved.reservation,
        estimate: JSON.parse(saved.quote),
        slot,
        versionedHash:
          transport === 'BLOB' ? material.versionedHash : undefined,
      })
    }
  } finally {
    db.close()
  }
  writeFileSync(
    join(dir, 'bb024.json'),
    json({
      ticket: 'BB-024',
      activeFork: 'electra',
      genesis,
      registry,
      chainId: deployment.chainId,
      deploymentTx: creation.hash,
      batchHash: batch.hash,
      byteLength: batch.byteLength,
      eventId: id,
      steps,
    }) + '\n',
  )
}
run().catch((err) => {
  process.stderr.write(
    'Qualification failed: ' +
      (err.name ?? 'Error') +
      ' ' +
      (err.code ?? '') +
      ' at ' +
      (err.stack
        ?.split('\n')
        .find((l) => l.includes('qualify.mjs'))
        ?.match(/qualify\.mjs:\d+:\d+/)?.[0] ?? 'RPC') +
      '\n',
  )
  process.exitCode = 1
})
