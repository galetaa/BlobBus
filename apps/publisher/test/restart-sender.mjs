// The RPC peer is loopback-only. PostgreSQL, signer, serialized EIP-1559
// transaction, worker lifecycle, lease expiry and reconciliation are real.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { restartWorker } from '../../../scripts/test/restart-worker.mjs'
import { once } from 'node:events'
import { writeFile, mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sha256Hex } from '@blobbus/config'
import { provisionSender } from '../dist/sender-account.js'
import { testDatabaseUrl } from '../../../packages/db/test/connection.mjs'

export async function qualifySenderRestart(
  t,
  { pool, ctx, store, signed, owner, raw },
) {
  const dir = await mkdtemp(join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'sender-'))
  const path = async (name, value) => {
    const f = join(dir, name)
    await writeFile(f, value, { mode: 0o600, flag: 'wx' })
    return f
  }
  const key = '0x' + '2'.padStart(64, '0'),
    payer = privateKeyToAccount(key).address.toLowerCase()
  const address = store.manifest.domain.verifyingContract,
    chain = store.manifest.domain.chainId
  const fees = {
    requiredTransport: 'CALLDATA',
    maxFeePerGas: '10',
    maxPriorityFeePerGas: '1',
    maxFeePerBlobGas: '10',
    maxGasLimit: '30000000',
    gasMarginBps: '11000',
  }
  const account = await provisionSender(owner, ctx, payer, '0', '1000000000')
  const event = await signed()
  await store.admit(event)
  const creation = '0x' + '11'.repeat(32),
    genesis = '0x' + '10'.repeat(32),
    code = '0x6000'
  const deployment = JSON.stringify({
    chainId: String(chain),
    genesisHash: genesis,
    registryAddress: address,
    firstScanBlock: '1',
    deploymentBlockNumber: '1',
    deploymentBlockHash: creation,
    runtimeBytecodeHash: keccak256(code),
    activeFork: 'electra',
    wrapper: 'EIP-4844 v0',
  })
  const submitted = Promise.withResolvers(),
    observing = Promise.withResolvers(),
    release = Promise.withResolvers()
  let wire,
    hash,
    mined = false,
    lookedUp = false,
    sends = 0
  async function rpc(method, args) {
    switch (method) {
      case 'eth_chainId':
        return '0x' + chain.toString(16)
      case 'eth_getCode':
        return code
      case 'eth_blockNumber':
        return '0x1'
      case 'eth_getBlockByNumber':
        return args[0] === '0x0'
          ? { number: '0x0', hash: genesis }
          : {
              number: '0x1',
              hash: creation,
              gasLimit: '0x1c9c380',
              baseFeePerGas: '0x2',
              transactions: mined ? [hash] : [],
            }
      case 'eth_estimateGas':
        return '0xc350'
      case 'eth_getBalance':
        return '0x1000000000'
      case 'eth_feeHistory':
        return { oldestBlock: '0x1', baseFeePerBlobGas: ['0x1', '0x1'] }
      case 'eth_getTransactionCount':
        return mined || (wire && args[1] === 'pending') ? '0x1' : '0x0'
      case 'eth_sendRawTransaction':
        sends++
        wire = args[0]
        hash = keccak256(wire)
        submitted.resolve()
        await release.promise
        return hash
      case 'eth_getTransactionReceipt':
        if (args[0] !== hash) return null
        if (wire && !lookedUp) {
          lookedUp = true
          observing.resolve()
          await release.promise
        }
        return mined
          ? {
              transactionHash: hash,
              blockHash: creation,
              blockNumber: '0x1',
              from: payer,
              to: address,
              status: '0x1',
              gasUsed: '0x5208',
              effectiveGasPrice: '0x3',
            }
          : null
      case 'eth_getTransactionByHash':
        return args[0] === hash
          ? { hash, from: payer, to: address, nonce: '0x0', blockHash: null }
          : null
      default:
        throw Error('unexpected fixture method ' + method)
    }
  }
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/eth/v2/beacon/blocks/head') {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          version: 'electra',
          execution_optimistic: false,
          data: {
            message: {
              body: {
                execution_payload: { block_number: '1', block_hash: creation },
              },
            },
          },
        }),
      )
      return
    }
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const { method, params, id } = JSON.parse(Buffer.concat(parts))
    try {
      const result = await rpc(method, params)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    } catch {
      res.writeHead(500).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const children = []
  t.after(async () => {
    release.resolve()
    for (const worker of children) await worker.close()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const endpoint = await path(
    'endpoint',
    'http://127.0.0.1:' + server.address().port,
  )
  const env = {
    BB_SUPERVISED: '1',
    BB_CONTEXT_ID: ctx,
    BB_SIGNER_ACCOUNT_ID: account,
    BB_APP_MANIFEST_FILE: await path('app.json', raw),
    BB_APP_MANIFEST_SHA256: store.manifest.digest,
    BB_ADMISSION_POLICY_FILE: await path(
      'policy.json',
      JSON.stringify(store.config.policy),
    ),
    BB_SCHEMA_DIR: fileURLToPath(
      new URL('../../../packages/config/schemas/', import.meta.url),
    ),
    BB_DEPLOYMENT_MANIFEST_FILE: await path('deployment.json', deployment),
    BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(Buffer.from(deployment)),
    BB_DISPATCH_FEES_FILE: await path('fees.json', JSON.stringify(fees)),
    BB_PAYER_KEY_FILE: await path('test-payer', key),
    BB_EL_URL_FILE: endpoint,
    BB_CL_URL_FILE: endpoint,
    BB_RPC_SOURCE_ID: 'restart-fixture',
    BB_PUBLISHER_DB_URL_FILE: await path(
      'publisher.url',
      testDatabaseUrl('bb_test_publisher'),
    ),
  }
  function start() {
    const worker = restartWorker(
      new URL('../dist/cli.js', import.meta.url),
      'dispatch-worker',
      env,
    )
    children.push(worker)
    return worker
  }
  const retained = async () =>
    (
      await pool.query(
        `SELECT f.id AS family,t.id,t.state,f.resolution,f.account_nonce::text,t.network_bytes,t.tx_hash,a.fencing_token,a.next_nonce::text
    FROM publisher.nonce_families f JOIN publisher.tx_attempts t ON t.family_id=f.id JOIN publisher.signer_accounts a ON a.id=f.signer_account_id WHERE a.id=$1`,
        [account],
      )
    ).rows
  const first = start()
  await first.observe(first.ready)
  await first.observe(submitted.promise)
  const [original] = await retained()
  assert.equal(original.state, 'SUBMITTING')
  assert.equal('0x' + original.network_bytes.toString('hex'), wire)
  assert.equal(original.tx_hash.toString('hex'), hash.slice(2))
  assert.equal(parseTransaction(wire).nonce, 0)
  assert.equal(
    (
      await recoverTransactionAddress({ serializedTransaction: wire })
    ).toLowerCase(),
    payer,
  )
  const begin = performance.now()
  first.child.kill('SIGKILL')
  assert.deepEqual(await first.exit, [null, 'SIGKILL'])
  const second = start()
  // Do not shorten the old 15-second sender lease. Hold the first receipt
  // lookup after takeover to independently check that readiness is still withheld.
  await second.observe(observing.promise)
  assert.equal(second.announced(), false)
  assert.equal((await retained())[0].state, 'SUBMITTING')
  release.resolve()
  const readyMs = (await second.observe(second.ready)) - begin
  const [reconciled] = await retained()
  assert.equal(reconciled.state, 'SUBMITTED')
  assert(BigInt(reconciled.fencing_token) > BigInt(original.fencing_token))
  mined = true
  let final
  for (;;) {
    const rows = await retained()
    assert.equal(rows.length, 1)
    final = rows[0]
    if (final.resolution === 'FINAL_SUCCESS') break
    assert(performance.now() - begin < 60000)
    await delay(50)
  }
  assert.equal(final.id, original.id)
  assert.equal(final.family, original.family)
  assert.deepEqual(final.network_bytes, original.network_bytes)
  assert.equal(final.next_nonce, '1')
  assert.equal(final.account_nonce, '0')
  assert.equal(sends, 1)
  const {
    rows: [settled],
  } = await pool.query(
    'SELECT state FROM publisher.queue_items WHERE context_id=$1 AND event_id=$2',
    [ctx, Buffer.from(event.expectedEventId.slice(2), 'hex')],
  )
  assert.equal(settled.state, 'SETTLED')
  const {
    rows: [budget],
  } = await pool.query(
    'SELECT reserved_wei::text,finalized_wei::text FROM publisher.sender_budgets WHERE account_id=$1 AND context_id=$2',
    [account, ctx],
  )
  assert.deepEqual(budget, { reserved_wei: '0', finalized_wei: '63000' })
  const continuedMs = performance.now() - begin
  assert(continuedMs <= 60000)
  second.child.kill('SIGTERM')
  assert.deepEqual(await second.exit, [0, null])
  const report = {
    test: 'T-NFR-003',
    scope: 'publisher sender',
    source: 'controlled loopback EL/CL fixture, PostgreSQL runtime role',
    fault: 'SIGKILL after raw bytes reached RPC, before reply',
    entry: 'apps/publisher/dist/cli.js dispatch-worker',
    readyMs,
    continuedMs,
    limitMs: 60000,
    originalState: original.state,
    recoveredState: reconciled.state,
    finalResolution: final.resolution,
    queueState: settled.state,
    finalizedWei: budget.finalized_wei,
    reservedWei: budget.reserved_wei,
    familyId: final.family,
    transactionHash: hash,
    eventId: event.expectedEventId,
    accountNonce: final.account_nonce,
    nextNonce: final.next_nonce,
    sends,
    leaseExpiryObserved: true,
  }
  if (process.env.BB_SENDER_RESTART_EVIDENCE) {
    const git = (...args) => {
      const result = spawnSync('git', args, { encoding: 'utf8' })
      return result.status === 0 ? result.stdout.trim() : null
    }
    const status = git('status', '--porcelain', '--untracked-files=no')
    const provenance = {
      commit: git('rev-parse', 'HEAD'),
      trackedChanges: status === null ? null : status !== '',
      observedAt: new Date().toISOString(),
      node: process.version,
      postgres: (await pool.query('SHOW server_version')).rows[0].server_version,
      manifestDigest: store.manifest.digest,
    }
    await writeFile(
      process.env.BB_SENDER_RESTART_EVIDENCE,
      JSON.stringify({ ...report, ...provenance }, null, 2) + '\n',
      { flag: 'wx' },
    )
  }
  t.diagnostic(
    JSON.stringify({ readyMs, continuedMs, queueState: settled.state }),
  )
}
