import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { formatApiKey } from '@blobbus/config/api-key'
import { readFileSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'
import pg from 'pg'
import {
  bytesToHex,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  numberToHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope } from '@blobbus/config'
import { reencodeDecodedBatch, hashEvent } from '@blobbus/protocol'
import { publicationAbi, publicationEvents } from '@blobbus/chain'
import { migrateStore } from '@blobbus/db/migrations'
import { HeaderScanner, provisionReader } from '../dist/scanner.js'
import { readerReadiness } from '../dist/health.js'
import { deliveryServer } from '../dist/delivery-api.js'
import { verifyNext } from '../dist/verifier-store.js'
const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const app = readApplication(
  fileURLToPath(new URL('application.json', fixtures)),
  readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(),
  fileURLToPath(new URL('../../../packages/config/schemas/', import.meta.url)),
)
const wire = JSON.parse(readFileSync(new URL('event.json', fixtures)))
const hash = (n) => '0x' + n.toString(16).padStart(64, '0')
const actor = wire.producer
test('Range retry commits logs with cursor, preserves orphaned evidence, retains mixed record verdicts and halts on finalized contradiction', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    db = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), db.end()]))
  await migrateStore(owner, 'reader')
  const ctx = await provisionReader(owner, app, '1')
  await migrateStore(owner, 'control')
  const auth = new pg.Pool({ user: 'bb_test_intake_auth' })
  t.after(() => auth.end())
  let calls = 0,
    online = true
  const readiness = readerReadiness(db, auth, ctx, app, async () => {
    calls++
    if (!online) throw new Error('SOURCE_DETAIL_MUST_STAY_PRIVATE')
  })
  const health = deliveryServer(db, auth, ctx, app.appId, readiness)
  t.after(() => health.close())
  assert.equal((await health.inject('/health/live')).statusCode, 200)
  assert.equal(calls, 0)
  assert.equal((await health.inject('/health/ready')).statusCode, 200)
  online = false
  const offline = await health.inject('/health/ready')
  assert.equal(offline.statusCode, 503)
  assert.equal(offline.json().reason, 'CHAIN_SOURCE_UNAVAILABLE')
  assert.ok(!offline.body.includes('SOURCE_DETAIL'))
  online = true
  const check = await verifyEnvelope(wire, app)
  assert(check.valid)
  const { record, context } = check.event
  const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0'))
  const invalid = { ...record, payload: bytesToHex(Buffer.from('{}')) }
  const badId = hashEvent(app.domain, {
    ...invalid,
    appId: app.appId,
    payloadHash: keccak256(invalid.payload),
  })
  invalid.signature = await signer.sign({ hash: badId })
  const blocks = [hash(0), hash(1), hash(2)],
    parent0 = hash(255)
  const quantities = (x) => ({
    number: numberToHex(x),
    hash: blocks[x],
    parentHash: blocks[x - 1] ?? parent0,
    timestamp: numberToHex(100 + x),
  })
  let tip = 2,
    finalHeight = 0,
    wideFailures = 0,
    breakReceipt = true,
    switchEmptyRange = false
  const txs = new Map()
  function publish(height, txHash, records) {
    const bytes = bytesToHex(reencodeDecodedBatch({ ...context, records }))
    const length = (bytes.length - 2) / 2,
      batchHash = keccak256(bytes)
    const data = encodeAbiParameters(
      [{ type: 'uint16' }, { type: 'uint32' }, { type: 'uint32' }],
      [1, length, records.length],
    )
    const topics = encodeEventTopics({
      abi: publicationEvents,
      eventName: 'CalldataBatchPublished',
      args: { appId: app.appId, batchHash, publisher: actor },
    })
    const log = {
      address: wire.registry,
      topics,
      data,
      removed: false,
      transactionHash: txHash,
      blockHash: blocks[height],
      blockNumber: numberToHex(height),
      transactionIndex: '0x0',
      logIndex: '0x0',
    }
    const input = encodeFunctionData({
      abi: publicationAbi,
      functionName: 'publishCalldata',
      args: [app.appId, 1, records.length, bytes],
    })
    txs.set(txHash, {
      log,
      tx: {
        hash: txHash,
        input,
        from: actor,
        to: wire.registry,
        blockHash: log.blockHash,
        blockNumber: log.blockNumber,
        transactionIndex: '0x0',
      },
    })
  }
  publish(1, hash(99), [record])
  publish(2, hash(100), [record])
  async function rpc(method, params) {
    if (method === 'eth_chainId') return numberToHex(app.domain.chainId)
    if (method === 'eth_getBlockByNumber')
      return quantities(
        params[0] === 'finalized'
          ? finalHeight
          : params[0] === 'latest'
            ? tip
            : Number(BigInt(params[0])),
      )
    if (method === 'eth_getLogs') {
      const { fromBlock, toBlock, topics } = params[0],
        from = Number(BigInt(fromBlock)),
        to = Number(BigInt(toBlock))
      if (to > from) {
        wideFailures++
        throw Error('range limit')
      }
      if (switchEmptyRange) {
        switchEmptyRange = false
        blocks[from] = hash(33)
        return []
      }
      return [...txs.values()]
        .map((x) => x.log)
        .filter(
          (l) =>
            Number(BigInt(l.blockNumber)) === from &&
            l.blockHash === blocks[from] &&
            topics.every(
              (topic, index) =>
                topic === null ||
                (Array.isArray(topic) ? topic : [topic]).includes(
                  l.topics[index],
                ),
            ),
        )
    }
    const entry = txs.get(params[0])
    if (method === 'eth_getTransactionReceipt')
      return {
        ...entry.log,
        transactionHash: params[0],
        from: actor,
        to: wire.registry,
        status: '0x1',
        logs: breakReceipt ? [] : [entry.log],
      }
    if (method === 'eth_getTransactionByHash') return entry.tx
    throw Error('unexpected RPC')
  }
  const scan = new HeaderScanner(db, ctx, app, rpc, 'test-branch')
  const verify = () =>
    verifyNext(
      db,
      ctx,
      app,
      rpc,
      async () => {
        throw Error('unexpected CL for calldata')
      },
      'test-branch',
    )
  await assert.rejects(scan.scan(2), /RECEIPT_LOG_MISMATCH/)
  assert.equal(
    (
      await db.query(
        'SELECT last_number FROM reader.scan_cursors WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].last_number,
    null,
  )
  assert.equal(
    (
      await db.query(
        'SELECT count(*) AS n FROM reader.publications WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].n,
    '0',
  )
  breakReceipt = false
  await scan.scan(2)
  await scan.scan(2)
  assert(wideFailures >= 2)
  assert.equal((await verify()).state, 'VALID')
  assert.equal((await verify()).state, 'VALID')
  assert.equal((await verify()).state, 'IDLE')
  assert.equal(
    (
      await db.query(
        'SELECT count(*) n FROM reader.event_contents WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].n,
    '1',
  )
  assert.equal(
    (
      await db.query(
        'SELECT count(*) n FROM reader.event_occurrences WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].n,
    '2',
  )
  blocks[2] = hash(22)
  publish(2, hash(101), [
    { ...record, signature: record.signature.slice(0, -2) },
    invalid,
    record,
  ])
  assert.equal((await scan.scan(2)).state, 'REWOUND')
  await scan.scan(2)
  const key = randomUUID(),
    secret = randomBytes(32)
  await owner.query(
    "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1::uuid,$1::uuid::text,$1::uuid::text,'reader','unused','{}','viewer','ACTIVE')",
    [key],
  )
  await owner.query(
    "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$1,'reader','local-demo')",
    [key, createHash('sha256').update(secret).digest()],
  )
  await owner.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
    [
      key,
      Buffer.from(app.appId.slice(2), 'hex'),
      Buffer.from(wire.producer.slice(2), 'hex'),
      wire.producerEpoch,
      wire.serviceClass,
    ],
  )
  const headers = { authorization: 'Bearer ' + formatApiKey(key, secret) }
  const read = async (publicationId) => {
    const response = await health.inject({
      url: '/v1/publications/' + publicationId,
      headers,
    })
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const {
    rows: [{ id: newPublication }],
  } = await db.query(
    'SELECT id FROM reader.publications WHERE context_id=$1 AND tx_hash=$2',
    [ctx, Buffer.from(hash(101).slice(2), 'hex')],
  )
  const pending = await read(newPublication)
  assert.equal(pending.verificationPending, true)
  assert(!Object.hasOwn(pending, 'batchStatus'))
  const verified = await verify()
  assert.equal(verified.state, 'PARTIALLY_VALID')
  assert.equal(verified.publicationId, newPublication)
  const evaluated = await read(newPublication)
  assert.equal(evaluated.batchStatus, 'PARTIALLY_VALID')
  assert.equal(evaluated.availability, 'AVAILABLE')
  assert.equal(evaluated.chainState, 'INCLUDED')
  assert.equal(evaluated.verificationPending, false)
  assert.deepEqual(
    evaluated.records.map((r) => [
      r.recordIndex,
      r.result,
      r.authenticAuthorized,
    ]),
    [
      [0, 'INVALID_SIGNATURE', false],
      [1, 'INVALID_SCHEMA', true],
      [2, 'VALID', true],
    ],
  )
  assert.equal(evaluated.observations[0].sourceId, 'test-branch')
  const histories = await db.query(
    'SELECT b.canonical,count(*) n FROM reader.event_occurrences o JOIN reader.publications p ON p.id=o.publication_id JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash WHERE p.context_id=$1 GROUP BY b.canonical ORDER BY b.canonical',
    [ctx],
  )
  assert.deepEqual(histories.rows, [
    { canonical: false, n: '1' },
    { canonical: true, n: '4' },
  ])
  assert.equal(
    (
      await db.query(
        'SELECT count(*) n FROM reader.conflict_evidence WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].n,
    '1',
  )
  assert.equal(
    (
      await db.query(
        "SELECT count(*) n FROM reader.event_validation WHERE context_id=$1 AND verification='CONFLICT'",
        [ctx],
      )
    ).rows[0].n,
    '2',
  )
  finalHeight = 2
  await scan.scan()
  assert.equal(
    (
      await db.query(
        'SELECT finalized_number FROM reader.scan_cursors WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].finalized_number,
    '2',
  )
  // The range initially has no matching logs. Its tip changes during eth_getLogs.
  // The cursor must stay before the range until its replacement has been scanned.
  blocks[3] = hash(3)
  tip = 3
  switchEmptyRange = true
  await assert.rejects(scan.scan(1), /HEAD_CHANGED/)
  assert.equal(
    (
      await db.query(
        'SELECT last_number FROM reader.scan_cursors WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].last_number,
    '2',
  )
  blocks[2] = hash(23)
  assert.equal((await scan.scan()).state, 'HALT')
  assert.equal((await scan.scan()).state, 'HALT')
  assert.equal(
    (
      await db.query(
        'SELECT count(*) n FROM reader.event_occurrences WHERE context_id=$1',
        [ctx],
      )
    ).rows[0].n,
    '5',
  )
  const beforeHalt = calls
  const halted = await health.inject('/health/ready')
  assert.equal(halted.statusCode, 503)
  assert.equal(halted.json().reason, 'SCAN_HALTED')
  assert.equal((await health.inject('/health/live')).statusCode, 200)
  assert.equal(calls, beforeHalt)
})
