import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { privateKeyToAccount } from 'viem/accounts'
import {
  RpcRequestError,
  decodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  fromRlp,
} from 'viem'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope } from '@blobbus/config'
import {
  registryBatch,
  createElectraSidecar,
  estimateElectraCall,
  registryCall,
  publicationAbi,
  signRegistryTransaction,
  priceTransports,
  estimateRegistryBatch,
  quoteIsFresh,
} from '../dist/index.js'

test('One verified batch binds both Registry calls, KZG material, typed tx hash and recovered payer', async () => {
  const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
  const manifest = readApplication(
    fileURLToPath(new URL('application.json', fixtures)),
    readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(),
    fileURLToPath(new URL('../../config/schemas/', import.meta.url)),
  )
  const e = await verifyEnvelope(
    JSON.parse(readFileSync(new URL('event.json', fixtures))),
    manifest,
  )
  assert(e.valid)
  const batch = registryBatch(e.event.context, [e.event])
  const payer = privateKeyToAccount('0x' + '2'.padStart(64, '0'))
  assert.throws(
    () => createElectraSidecar(batch, 'fulu'),
    /UNSUPPORTED_BLOB_FORK/,
  )
  const simulation = estimateElectraCall(batch, 'BLOB')
  assert.throws(
    () => estimateElectraCall({ ...batch }, 'BLOB'),
    /UNVERIFIED_BATCH/,
  )
  const material = createElectraSidecar(batch, 'electra')
  assert.deepEqual(simulation, registryCall(batch, 'BLOB', material))
  assert.throws(
    () => registryCall(batch, 'BLOB', { ...material }),
    /SIDECAR_BATCH_MISMATCH/,
  )
  const canonical = {
    number: '0x1',
    hash: '0x' + 'ab'.repeat(32),
    gasLimit: '0xfffff',
    baseFeePerGas: '0x5',
  }
  const rpc = async (method, params) => {
    if (method === 'eth_estimateGas') {
      if (params[0].type === '0x3')
        throw new RpcRequestError({
          body: {},
          url: 'http://localhost',
          error: { code: 3, message: 'execution reverted' },
        })
      return '0x7700'
    }
    return {
      eth_blockNumber: '0x1',
      eth_getBlockByNumber: canonical,
      eth_chainId: '0x7a69',
      eth_getBalance: '0xffffffffffff',
      eth_feeHistory: { oldestBlock: '0x1', baseFeePerBlobGas: ['0x1', '0x2'] },
    }[method]
  }
  const policy = {
    maxFeePerGas: 15n,
    maxPriorityFeePerGas: 1n,
    maxFeePerBlobGas: 15n,
    maxGasLimit: 100000n,
    gasMarginBps: 10000n,
  }
  const funds = {
    totalBudget: 10n ** 18n,
    activeUpperReservations: 0n,
    finalizedDebits: 0n,
  }
  const estimated = await estimateRegistryBatch(
    rpc,
    batch,
    material,
    payer.address.toLowerCase(),
    policy,
    funds,
  )
  const estimatedFromCommitment = await estimateRegistryBatch(
    rpc,
    batch,
    undefined,
    payer.address.toLowerCase(),
    policy,
    funds,
  )
  assert.deepEqual(estimatedFromCommitment, estimated)
  assert.equal(estimated.prices.blob.reason, 'ESTIMATE_UNAVAILABLE')
  assert.equal(estimated.prices.selected.transport, 'CALLDATA')
  await assert.rejects(
    estimateRegistryBatch(
      async (method, params) => {
        if (method === 'eth_estimateGas') throw Error('RPC timeout')
        return rpc(method, params)
      },
      batch,
      material,
      payer.address.toLowerCase(),
      policy,
      funds,
    ),
    /RPC timeout/,
  )
  for (const transport of ['BLOB', 'CALLDATA']) {
    const call = registryCall(batch, transport, material)
    const decoded = decodeFunctionData({ abi: publicationAbi, data: call.data })
    assert.deepEqual(
      decoded.args,
      transport === 'BLOB'
        ? [manifest.appId, 1, batch.byteLength, 1, 0]
        : [manifest.appId, 1, 1, batch.bytes],
    )
    const terms = {
      nonce: 7n,
      gasLimit: 100000n,
      maxFeePerGas: 20n,
      maxPriorityFeePerGas: 1n,
      maxFeePerBlobGas: transport === 'BLOB' ? 10n : 0n,
    }
    const signed = await signRegistryTransaction(
      batch,
      transport,
      material,
      terms,
      payer.address.toLowerCase(),
      (hash) => payer.sign({ hash }),
    )
    assert.equal(
      await recoverTransactionAddress({
        serializedTransaction: signed.rawTransaction,
      }),
      payer.address,
    )
    assert.equal(keccak256(signed.rawTransaction), signed.hash)
    const parsed = parseTransaction(signed.networkBytes)
    assert.equal(parsed.data, call.data)
    assert.equal(parsed.to.toLowerCase(), batch.registry)
    assert.equal(parsed.nonce, 7)
    assert.equal(parsed.gas, terms.gasLimit)
    assert.equal(parsed.chainId, Number(batch.chainId))
    if (transport === 'BLOB') {
      assert.notEqual(signed.networkBytes, signed.rawTransaction)
      assert.deepEqual(parsed.sidecars, [material.sidecar])
      assert.deepEqual(parsed.blobVersionedHashes, [material.versionedHash])
    } else assert.equal(signed.networkBytes, signed.rawTransaction)
    const changed = await signRegistryTransaction(
      batch,
      transport,
      material,
      { ...terms, nonce: 2n ** 60n + 1n },
      payer.address.toLowerCase(),
      (hash) => payer.sign({ hash }),
    )
    assert.equal(
      BigInt(fromRlp('0x' + changed.rawTransaction.slice(4))[1]),
      2n ** 60n + 1n,
    )
  }
})
test('Integer estimates compare the identical plan, ties use calldata and both caps constrain upper costs', () => {
  const quote = {
    executionPrice: 10n,
    maxFeePerGas: 20n,
    blobBaseFee: 1n,
    maxFeePerBlobGas: 2n,
    networkGasCap: 1000n,
    blobGasPerBlob: 100n,
  }
  const funds = {
    balance: 10000n,
    totalBudget: 10000n,
    finalizedDebits: 100n,
    activeUpperReservations: 200n,
  }
  const gas = (n) => ({ gasEstimate: n, gasLimit: n + 1n })
  const prices = (q, f, c, b) =>
    priceTransports({ ...quote, ...q }, { ...funds, ...f }, c, b)
  assert.equal(prices({}, {}, gas(30n), gas(19n)).selected.transport, 'BLOB')
  const required = priceTransports(quote, funds, gas(30n), gas(19n), 'CALLDATA')
  assert.equal(required.selected.transport, 'CALLDATA')
  assert.equal(required.blob.feasible, true)
  assert.equal(
    priceTransports(quote, funds, gas(1001n), gas(19n), 'CALLDATA').selected,
    null,
  )
  assert.equal(
    prices({}, {}, gas(30n), gas(20n)).selected.transport,
    'CALLDATA',
  )
  assert.equal(prices({}, {}, gas(1001n), null).calldata.reason, 'GAS_CAP')
  assert.equal(
    prices({}, { balance: 10n }, gas(30n), null).calldata.reason,
    'INSUFFICIENT_BALANCE',
  )
  assert.equal(
    prices({}, { runRemaining: 99n }, gas(30n), null).calldata.reason,
    'BUDGET_EXHAUSTED',
  )
  assert.equal(prices({}, { totalBudget: 919n }, gas(30n), null).selected, null)
  assert.equal(
    prices({}, { totalBudget: 920n }, gas(30n), null).selected.upperWei,
    620n,
  )
  assert.equal(
    prices({ maxFeePerBlobGas: 0n }, {}, null, gas(19n)).blob.reason,
    'FEE_CAP',
  )
})
test('Quote freshness checks canonical hash even at the same height', async () => {
  const hash = '0x' + 'ab'.repeat(32),
    other = '0x' + 'bc'.repeat(32)
  const source = { number: 8n, hash }
  function rpc(height, canonical) {
    return async (method) =>
      method === 'eth_blockNumber'
        ? height
        : {
            hash: canonical,
            number: '0x8',
            gasLimit: '0xffff',
            baseFeePerGas: '0x2',
          }
  }
  assert(await quoteIsFresh(rpc('0xa', hash), source))
  assert(!(await quoteIsFresh(rpc('0xb', hash), source)))
  assert(!(await quoteIsFresh(rpc('0x8', other), source)))
})
