import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import test from 'node:test'
import { createElectraSidecar, registryBatch } from '@blobbus/chain'
import { verifyEnvelope } from '@blobbus/config'
import { readApplication } from '@blobbus/config/files'
import { retrievePublication } from '../dist/retrieve.js'

test('Missing and damaged sources preserve distinct observations through successful KZG recovery', async () => {
  const fixture = new URL('../../../fixtures/gpu-v1/', import.meta.url)
  const app = readApplication(
    fileURLToPath(new URL('application.json', fixture)),
    readFileSync(new URL('application.sha256', fixture), 'utf8').trim(),
    fileURLToPath(
      new URL('../../../packages/config/schemas/', import.meta.url),
    ),
  )
  const signed = JSON.parse(readFileSync(new URL('event.json', fixture)))
  const { event } = await verifyEnvelope(signed, app)
  const batch = registryBatch(event.context, [event])
  const { sidecar, versionedHash } = createElectraSidecar(batch, 'electra')
  const blockHash = '0x' + '02'.repeat(32),
    txHash = '0x' + '03'.repeat(32)
  const pub = {
    transport: 'BLOB',
    actor: signed.producer,
    txHash,
    txIndex: 0n,
    blockHash,
    blockNumber: 1n,
    advertised: {
      appId: app.appId,
      codecVersion: 1,
      byteLength: batch.byteLength,
      messageCount: 1,
      blobIndex: 0,
      versionedHash,
    },
  }
  const tx = {
    hash: txHash,
    from: pub.actor,
    to: app.domain.verifyingContract,
    input: batch.blobCalldata,
    blockHash,
    blockNumber: '0x1',
    transactionIndex: '0x0',
    blobVersionedHashes: [versionedHash],
  }
  const rpc = async (method) => {
    if (method === 'eth_getTransactionByHash') return tx
    assert.equal(method, 'eth_getBlockByHash')
    return {
      hash: blockHash,
      number: '0x1',
      parentHash: '0x' + '00'.repeat(32),
      timestamp: '0x6',
      transactions: [tx],
    }
  }
  const valid = {
    index: '0',
    blob: sidecar.blob,
    kzg_commitment: sidecar.commitment,
    kzg_proof: sidecar.proof,
  }
  const damaged = sidecar.blob.slice(0, -2) + '01'
  const digest = (hex) =>
    createHash('sha256')
      .update(Buffer.from(hex.slice(2), 'hex'))
      .digest('hex')
  const observations = []
  for (const [data, expected, observed] of [
    [[], 'SIDECAR_UNAVAILABLE', null],
    [
      [{ ...valid, kzg_commitment: '0x' + '00'.repeat(48) }],
      'COMMITMENT_MISMATCH',
      digest(valid.blob),
    ],
    [[{ ...valid, blob: damaged }], 'INVALID_BLOB_PROOF', digest(damaged)],
    [[valid], null, digest(valid.blob)],
  ]) {
    const beacon = async (path) => {
      if (path === '/eth/v1/beacon/genesis')
        return { data: { genesis_time: '0' } }
      if (path === '/eth/v1/config/spec')
        return { data: { SECONDS_PER_SLOT: '6' } }
      if (path === '/eth/v2/beacon/blocks/1')
        return {
          version: 'electra',
          data: {
            message: {
              slot: '1',
              body: {
                execution_payload: { block_hash: blockHash },
                blob_kzg_commitments: [sidecar.commitment],
              },
            },
          },
        }
      assert.equal(path, '/eth/v1/beacon/blob_sidecars/1?indices=0')
      return { data }
    }
    const retrieve = () =>
      retrievePublication(
        pub,
        app,
        rpc,
        beacon,
        [{ name: 'network' }],
        observations,
      )
    if (expected) await assert.rejects(retrieve, (e) => e.code === expected)
    else {
      const result = await retrieve()
      assert.equal(result.structure, 'VALID')
      assert.equal(result.records[0].result.event.eventId, event.eventId)
    }
    const { material, ...metadata } = observations.at(-1)
    if (expected && observed) {
      assert.equal(material.kind, 'BLOB')
      assert.deepEqual(
        Buffer.from(material.bytes),
        Buffer.from(data[0].blob.slice(2), 'hex'),
      )
      assert.equal(material.commitment, data[0].kzg_commitment)
      assert.equal(material.proof, data[0].kzg_proof)
      assert.equal(material.beaconCommitment, sidecar.commitment)
    } else assert.equal(material, undefined)
    assert.deepEqual(metadata, {
      source: 'network',
      outcome: expected ? (observed ? 'CORRUPT' : 'UNAVAILABLE') : 'AVAILABLE',
      reason: expected,
      sha256: observed,
    })
  }
  assert.equal(observations.length, 4)
  assert.notEqual(observations[2].sha256, observations[3].sha256)
  const input = {
    ...pub,
    transport: 'CALLDATA',
    advertised: { ...pub.advertised, batchHash: '0x' + '00'.repeat(32) },
  }
  await assert.rejects(
    () =>
      retrievePublication(
        input,
        app,
        async () => ({ ...tx, input: batch.calldata }),
        () => assert.fail('Unexpected CL query'),
      ),
    (e) =>
      e.code === 'BATCH_HASH_MISMATCH' &&
      e.observedSha256 === digest(batch.bytes) &&
      e.material.kind === 'CALLDATA' &&
      Buffer.from(e.material.bytes).equals(
        Buffer.from(batch.bytes.slice(2), 'hex'),
      ),
  )
})
