import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { privateKeyToAccount } from 'viem/accounts'
import { keccak256, parseTransaction, decodeFunctionData } from 'viem'
import { readApplication } from '@blobbus/config/files'
import { publicationAbi } from '@blobbus/chain'
import { decodeCanonicalBatch } from '@blobbus/protocol'
import {
  provisionDirect,
  DirectJournal,
  DirectPublisher,
} from '../dist/direct.js'
import { SubmissionFailure } from '../dist/index.js'
import { ReaderEventFailure } from '../dist/reader-event.js'

const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const manifest = readApplication(
  fileURLToPath(new URL('application.json', fixtures)),
  readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(),
  fileURLToPath(new URL('../../config/schemas/', import.meta.url)),
)
const event = JSON.parse(readFileSync(new URL('event.json', fixtures)))
const signer = privateKeyToAccount('0x' + '2'.padStart(64, '0')),
  payer = signer.address.toLowerCase(),
  upstreamPayer = '0x' + '44'.repeat(20)
const blockHash = (n) => '0x' + n.toString(16).padStart(64, '0')
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'bb-direct-')),
    path = join(root, 'sender.sqlite')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ctx = {
    chainId: String(manifest.domain.chainId),
    registry: manifest.domain.verifyingContract,
    appId: manifest.appId,
    payer,
    upstreamPayer,
    initialNonce: '0',
    totalWei: '10000000',
  }
  provisionDirect(path, ctx)
  let journal = new DirectJournal(path)
  t.after(() => journal.close())
  const chain = {
    height: 1,
    mined: null,
    visible: false,
    pending: 0,
    latest: 0,
    finalized: 0,
    branch: 1,
    drop: true,
    sends: [],
    signed: 0,
  }
  const rpc = async (method, params) => {
    switch (method) {
      case 'eth_chainId':
        return '0x7a69'
      case 'eth_blockNumber':
        return '0x' + chain.height.toString(16)
      case 'eth_getBlockByNumber': {
        const tag = params[0]
        const n =
          tag === 'latest'
            ? chain.height
            : tag === 'finalized'
              ? chain.finalized
              : Number(BigInt(tag))
        return {
          number: '0x' + n.toString(16),
          hash: blockHash(n === 2 ? chain.branch + 100 : n),
          baseFeePerGas: '0x1',
          gasLimit: '0x100000',
          transactions:
            n === 2 && chain.mined ? [chain.mined.transactionHash] : [],
        }
      }
      case 'eth_getBalance':
        return '0x3b9aca00'
      case 'eth_getTransactionCount':
        return (
          '0x' +
          (params[1] === 'latest' ? chain.latest : chain.pending).toString(16)
        )
      case 'eth_feeHistory':
        return {
          oldestBlock: '0x' + chain.height.toString(16),
          baseFeePerBlobGas: ['0x1', '0x1'],
        }
      case 'eth_estimateGas':
        return '0x5208'
      case 'eth_getTransactionReceipt':
        return chain.mined?.transactionHash === params[0] ? chain.mined : null
      case 'eth_getTransactionByHash':
        return chain.visible &&
          chain.sends.some((raw) => keccak256(raw) === params[0])
          ? {
              hash: params[0],
              from: payer,
              to: ctx.registry,
              nonce: '0x0',
              blockHash: null,
            }
          : null
      case 'eth_sendRawTransaction': {
        chain.sends.push(params[0])
        if (chain.drop) {
          chain.drop = false
          throw new Error('RESPONSE_LOST')
        }
        chain.visible = true
        chain.pending = 1
        return keccak256(params[0])
      }
      default:
        throw new Error('unexpected RPC ' + method)
    }
  }
  let now = 100
  const network = {
    rpc,
    checkDeployment: async () => {},
    fees: {
      maxFeePerGas: 3n,
      maxPriorityFeePerGas: 1n,
      maxFeePerBlobGas: 2n,
      maxGasLimit: 1000000n,
      gasMarginBps: 10000n,
    },
    sign: async (hash) => {
      chain.signed++
      return signer.sign({ hash })
    },
  }
  const clients = {
    publisher: {
      getStatus: async () => {
        throw new SubmissionFailure('TEMPORARILY_UNAVAILABLE', true)
      },
    },
    reader: {
      get: async () => {
        throw new ReaderEventFailure(404, 'READER_EVENT_NOT_FOUND')
      },
    },
  }
  const service = (application = manifest) =>
    new DirectPublisher(
      journal,
      application,
      network,
      clients.publisher,
      clients.reader,
      () => now,
    )
  const req = {
    operationId: randomUUID(),
    mode: 'MANUAL',
    reason: 'PUBLISHER_UNAVAILABLE',
    events: [event],
  }
  const policy = {
    version: 1,
    allowedReasons: ['PUBLISHER_UNAVAILABLE'],
    allowPaidDuplicate: true,
    minWaitMs: 0,
    maxTxWei: '1000000',
    requiredTransport: 'CALLDATA',
  }
  const inspect = (sql) => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }
  return {
    chain,
    ctx,
    req,
    policy,
    service,
    clients,
    inspect,
    advance: (n) => {
      now += n
    },
    restart: () => {
      journal.close()
      journal = new DirectJournal(path)
    },
    account: () => journal.account(),
  }
}
test('direct payer cannot be a producer on another authorized lane', (t) => {
  const f = setup(t)
  const application = {
    ...manifest,
    lanes: [...manifest.lanes, { ...manifest.lanes[0], producer: payer }],
  }
  assert.throws(() => f.service(application), /DIRECT_SIGNER_NOT_SEPARATE/)
  assert.equal(f.chain.signed, 0)
})

test('direct calldata preserves the signed event, survives restart after send and charges exactly one finalized fee across replacements', async (t) => {
  const f = setup(t),
    { req, policy, chain } = f
  const created = await f.service().prepare(req, policy)
  assert.equal(created.state, 'PREPARED')
  assert.equal(f.account().reserved_wei, '63000')
  assert.deepEqual(await f.service().prepare(req, policy), created)
  await assert.rejects(
    f.service().prepare(req, { ...policy, maxTxWei: '900000' }),
    /IDEMPOTENCY_KEY_MISMATCH/,
  )
  assert.equal(
    (await f.service().submitPrepared(req.operationId)).state,
    'UNKNOWN',
  )
  f.restart()
  assert.equal(
    (await f.service().submitPrepared(req.operationId)).state,
    'SUBMITTED',
  )
  assert.equal(chain.signed, 1)
  assert.equal(chain.sends[0], chain.sends[1])
  const firstHash = keccak256(chain.sends[0]),
    tx = parseTransaction(chain.sends[0])
  const call = decodeFunctionData({ abi: publicationAbi, data: tx.data })
  assert.equal(call.functionName, 'publishCalldata')
  const decoded = decodeCanonicalBatch(
    Buffer.from(call.args[3].slice(2), 'hex'),
  )
  assert.equal(decoded.records[0].signature, event.signature)
  assert.equal(decoded.records[0].payload, event.payload)
  assert.equal(
    decoded.context?.registry ?? decoded.registry.toLowerCase(),
    event.registry,
  )
  await f.service().replaceFees(req.operationId, firstHash, {
    maxFee: '5',
    tip: '2',
    blobFee: '0',
  })
  assert.equal(f.account().reserved_wei, '105000')
  await f.service().submitPrepared(req.operationId)
  assert.equal(chain.signed, 2)
  const replacement = parseTransaction(chain.sends.at(-1))
  for (const field of ['nonce', 'data', 'to', 'gas', 'value'])
    assert.equal(replacement[field], tx[field])
  chain.height = 2
  chain.latest = 1
  const receipt = () => ({
    transactionHash: firstHash,
    blockHash: blockHash(chain.branch + 100),
    blockNumber: '0x2',
    from: payer,
    to: f.ctx.registry,
    status: '0x0',
    gasUsed: '0x5208',
    effectiveGasPrice: '0x2',
  })
  chain.mined = receipt()
  assert.equal(
    (await f.service().reconcile(req.operationId)).state,
    'MINED_REVERT',
  )
  assert.equal(f.account().reserved_wei, '105000')
  chain.branch++
  chain.mined = null
  chain.visible = false
  chain.pending = 0
  chain.latest = 0
  assert.equal((await f.service().reconcile(req.operationId)).state, 'UNKNOWN')
  chain.mined = { ...receipt(), status: '0x1' }
  chain.latest = 1
  chain.pending = 1
  chain.finalized = 2
  assert.equal(
    (await f.service().reconcile(req.operationId)).state,
    'FINAL_SUCCESS',
  )
  assert.equal(
    (await f.service().reconcile(req.operationId)).state,
    'FINAL_SUCCESS',
  )
  assert.equal(f.account().reserved_wei, '0')
  assert.equal(f.account().finalized_wei, '42000')
  assert.equal(
    f.inspect('SELECT * FROM direct_receipts WHERE canonical=0').length,
    1,
  )
  assert.deepEqual(
    f
      .inspect('SELECT kind,amount_wei FROM direct_ledger ORDER BY rowid')
      .map((r) => [r.kind, r.amount_wei]),
    [
      ['RESERVE', '63000'],
      ['RESERVE', '42000'],
      ['RELEASE', '105000'],
      ['ACTUAL', '42000'],
    ],
  )
})
test('manual default, stable waiting threshold, paid duplicate permission, budget cap and unknown nonce stop', async (t) => {
  const f = setup(t),
    { req, policy } = f
  await assert.rejects(
    f.service().prepare({ ...req, mode: 'AUTOMATIC' }, policy),
    /DIRECT_POLICY_DENIED/,
  )
  await assert.rejects(
    f
      .service()
      .prepare(
        { ...req, operationId: randomUUID() },
        { ...policy, allowPaidDuplicate: false },
      ),
    /PAID_DUPLICATE_NOT_ALLOWED/,
  )
  const delayed = { ...policy, minWaitMs: 1000 }
  await assert.rejects(
    f.service().prepare(req, delayed),
    /DIRECT_WAIT_THRESHOLD/,
  )
  f.advance(1000)
  f.restart()
  await assert.rejects(
    f
      .service()
      .prepare(
        { ...req, operationId: randomUUID() },
        { ...policy, maxTxWei: '10' },
      ),
    /TRANSPORT_INFEASIBLE/,
  )
  const plan = await f.service().prepare(req, delayed)
  const abort = globalThis.AbortSignal.abort()
  await assert.rejects(f.service().submitPrepared(plan.familyId, abort))
  assert.equal(f.chain.signed, 0)
  f.chain.latest = 1
  f.chain.pending = 1
  await assert.rejects(
    f.service().submitPrepared(plan.familyId),
    /UNEXPECTED_NONCE_CONSUMED/,
  )
  assert.equal(f.account().halt, 'UNEXPECTED_NONCE_CONSUMED')
  assert.equal(f.chain.sends.length, 0)
})
test('blob fallback persists separate signed type-3 transaction and network sidecar before the RPC call', async (t) => {
  const f = setup(t),
    policy = { ...f.policy, requiredTransport: 'BLOB' }
  const plan = await f.service().prepare(f.req, policy)
  assert.equal(plan.transport, 'BLOB')
  assert.equal(
    (await f.service().submitPrepared(plan.familyId)).state,
    'UNKNOWN',
  )
  const row = f.inspect(
    'SELECT tx_hash,raw_tx,network_bytes FROM direct_attempts',
  )[0]
  const signed = '0x' + Buffer.from(row.raw_tx).toString('hex')
  assert.equal(keccak256(signed), row.tx_hash)
  assert.equal(parseTransaction(signed).type, 'eip4844')
  assert(row.network_bytes.length > row.raw_tx.length + 131072)
  assert.equal(
    '0x' + Buffer.from(row.network_bytes).toString('hex'),
    f.chain.sends[0],
  )
})
