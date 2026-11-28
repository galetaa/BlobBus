import { formatApiKey } from '@blobbus/config/api-key'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { deliveryServer } from '../dist/delivery-api.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { Buffer } from 'node:buffer'
import pg from 'pg'
import {
  parseAbi,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  numberToHex,
  zeroHash,
  keccak256,
  bytesToHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  loadApplicationManifest,
  sha256Hex,
  verifyEnvelope,
} from '@blobbus/config'
import { hashCheckpoint, reencodeDecodedBatch } from '@blobbus/protocol'
import {
  publicationAbi,
  publicationEvents,
  checkpointAbi,
} from '@blobbus/chain'
import { migrateStore } from '@blobbus/db/migrations'
import { HeaderScanner, provisionReader } from '../dist/scanner.js'
import { verifyNext } from '../dist/verifier-store.js'
import { projectNext } from '../dist/projections.js'
import { evaluateCheckpoints } from '../dist/checkpoints.js'

const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL('../../../fixtures/gpu-v1/' + name, import.meta.url)),
  )
const abi = parseAbi([
  'event CheckpointPublished(bytes32 indexed checkpointId,bytes32 indexed appId,address indexed producer,bytes32 streamId,uint64 producerEpoch,uint64 lastSequence,bytes32 lastEventId,uint64 issuedAtMs,address relayer)',
])
const hash = (n) => '0x' + n.toString(16).padStart(64, '0')
test('Registry checkpoints use the deployed topic layout, bounded historical recovery, authorized signed prefixes and preserved contradictions', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    db = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), db.end()]))
  await migrateStore(owner, 'reader')
  const spec = { ...fixture('application.json'), chainId: '888100' }
  const raw = Buffer.from(JSON.stringify(spec)),
    manifest = loadApplicationManifest(
      raw,
      sha256Hex(raw),
      new Map(
        spec.schemas.map((s) => [
          s.file,
          readFileSync(
            new URL(
              '../../../packages/config/schemas/' + s.file,
              import.meta.url,
            ),
          ),
        ]),
      ),
    )
  const ctx = await provisionReader(owner, manifest, '1')
  const signed = { ...fixture('event.json'), chainId: spec.chainId }
  delete signed.expectedEventId
  const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0')),
    stranger = privateKeyToAccount('0x' + '9'.padStart(64, '0'))
  const digest = (await verifyEnvelope(signed, manifest)).eventId
  signed.signature = await signer.sign({ hash: digest })
  const event = (await verifyEnvelope(signed, manifest)).event
  const logs = [],
    txs = new Map(),
    actor = '0x' + '24'.repeat(20)
  let tip = 1,
    final = 0,
    skipCheckpoint = false
  function add(height, topics, data, input) {
    const id = hash(1000 + logs.length)
    const log = {
      blockNumber: numberToHex(height),
      blockHash: hash(height),
      logIndex: numberToHex(logs.length),
      transactionIndex: '0x0',
      transactionHash: id,
      address: spec.registry,
      topics,
      data,
    }
    logs.push(log)
    txs.set(id, {
      tx: {
        from: actor,
        to: spec.registry,
        hash: id,
        input,
        blockHash: log.blockHash,
        blockNumber: log.blockNumber,
        transactionIndex: '0x0',
      },
      log,
    })
  }
  async function statement(height, seq, tipId, account = signer) {
    const cp = {
      appId: spec.appId,
      producer: account.address.toLowerCase(),
      streamId: signed.streamId,
      producerEpoch: 0n,
      lastSequence: BigInt(seq),
      lastEventId: tipId,
      issuedAtMs: BigInt(1000 + height),
    }
    const id = hashCheckpoint(manifest.domain, cp),
      signature = await account.sign({ hash: id })
    add(
      height,
      encodeEventTopics({
        abi,
        eventName: 'CheckpointPublished',
        args: { checkpointId: id, appId: cp.appId, producer: cp.producer },
      }),
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'uint64' },
          { type: 'uint64' },
          { type: 'bytes32' },
          { type: 'uint64' },
          { type: 'address' },
        ],
        [cp.streamId, 0n, cp.lastSequence, tipId, cp.issuedAtMs, actor],
      ),
      encodeFunctionData({
        abi: checkpointAbi,
        functionName: 'publishCheckpoint',
        args: [cp, signature],
      }),
    )
    return id
  }
  const empty = await statement(1, 0, zeroHash),
    one = await statement(2, 1, digest),
    denied = await statement(2, 0, zeroHash, stranger)
  const bytes = bytesToHex(
    reencodeDecodedBatch({ ...event.context, records: [event.record] }),
  )
  add(
    3,
    encodeEventTopics({
      abi: publicationEvents,
      eventName: 'CalldataBatchPublished',
      args: {
        appId: spec.appId,
        batchHash: keccak256(bytes),
        publisher: actor,
      },
    }),
    encodeAbiParameters(
      [{ type: 'uint16' }, { type: 'uint32' }, { type: 'uint32' }],
      [1, (bytes.length - 2) / 2, 1],
    ),
    encodeFunctionData({
      abi: publicationAbi,
      functionName: 'publishCalldata',
      args: [spec.appId, 1, 1, bytes],
    }),
  )
  const future = await statement(4, 2, hash(90)),
    older = await statement(5, 1, digest),
    rival = await statement(6, 1, hash(999))
  const orphan = await statement(6, 0, zeroHash)
  async function rpc(method, params) {
    if (method === 'eth_chainId') return numberToHex(BigInt(spec.chainId))
    if (method === 'eth_getBlockByNumber') {
      const n =
        params[0] === 'latest'
          ? tip
          : params[0] === 'finalized'
            ? final
            : Number(BigInt(params[0]))
      return {
        hash: hash(n),
        number: numberToHex(n),
        parentHash: hash(Math.max(0, n - 1)),
        timestamp: numberToHex(n + 1),
      }
    }
    if (method === 'eth_getLogs') {
      const f = params[0]
      if (skipCheckpoint && f.topics[1] === null) return []
      return logs.filter(
        (l) =>
          BigInt(l.blockNumber) >= BigInt(f.fromBlock) &&
          BigInt(l.blockNumber) <= BigInt(f.toBlock) &&
          f.topics.every(
            (topic, i) =>
              topic === null ||
              (Array.isArray(topic) ? topic : [topic]).includes(l.topics[i]),
          ),
      )
    }
    const entry = txs.get(params[0])
    if (method === 'eth_getTransactionReceipt')
      return {
        ...entry.log,
        from: actor,
        to: spec.registry,
        status: '0x1',
        logs: [entry.log],
      }
    if (method === 'eth_getTransactionByHash') return entry.tx
    throw Error('Unexpected RPC method')
  }
  const scan = new HeaderScanner(db, ctx, manifest, rpc, 'fixture')
  async function drain() {
    for (let i = 0; i < 12; i++) {
      const r = await verifyNext(
        db,
        ctx,
        manifest,
        rpc,
        async () => {
          throw Error('unexpected CL')
        },
        'fixture',
      )
      if (r.state === 'IDLE') break
      assert(
        ['VALID', 'CHECKPOINT_VERIFIED'].includes(r.state),
        JSON.stringify(r),
      )
    }
    while (await projectNext(db, ctx)) {
      /* Drain the pending lane revisions. */
    }
    await evaluateCheckpoints(db, ctx)
  }
  async function check(id, state) {
    const r = await db.query(
      `SELECT status FROM reader.checkpoint_evaluations WHERE context_id=$1 AND checkpoint_id=$2 ORDER BY revision DESC LIMIT 1`,
      [ctx, Buffer.from(id.slice(2), 'hex')],
    )
    assert.equal(r.rows[0]?.status, state)
  }
  // Model the retained watermark of a version-8 reader whose filter missed block 1.
  skipCheckpoint = true
  final = 1
  await scan.scan()
  await owner.query('INSERT INTO reader.checkpoint_rescans VALUES($1,1,1)', [
    ctx,
  ])
  skipCheckpoint = false
  assert.deepEqual(await scan.recoverCheckpointRange(), {
    through: '1',
    publications: 1,
  })
  await drain()
  await check(empty, 'SATISFIED')
  tip = 2
  await scan.scan()
  await drain()
  await check(one, 'OBSERVED')
  final = 2
  await scan.scan()
  await drain()
  await check(one, 'FINALIZED_UNRESOLVED')
  await check(denied, 'FINALIZED_UNRESOLVED')
  tip = final = 3
  await scan.scan()
  await drain()
  await migrateStore(owner, 'control')
  const auth = new pg.Pool({ user: 'bb_test_intake_auth' }),
    api = deliveryServer(db, auth, ctx, spec.appId)
  t.after(async () => {
    await api.close()
    await auth.end()
  })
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
  const headers = { authorization: 'Bearer ' + formatApiKey(key, secret) }
  const read = (id) => api.inject({ url: '/v1/checkpoints/' + id, headers })
  assert.equal((await read(one)).statusCode, 403)
  await owner.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
    [
      key,
      Buffer.from(spec.appId.slice(2), 'hex'),
      Buffer.from(signed.producer.slice(2), 'hex'),
      signed.producerEpoch,
      signed.serviceClass,
    ],
  )
  assert.equal((await read(denied)).statusCode, 404)
  const detail = (await read(one)).json()
  assert.equal(detail.statement.lastEventId, digest)
  assert.equal(detail.chainState, 'FINALIZED')
  assert.equal(detail.evidenceState, 'SATISFIED')
  assert.equal(detail.authorization, 'AUTHORIZED')
  assert.equal(detail.verifiedThroughSequence, '1')
  assert.deepEqual(detail.reasonCodes, ['SIGNED_PREFIX_VERIFIED'])
  assert.equal(detail.occurrences[0].chainState, 'FINALIZED')
  const pub = (
    await api.inject({
      url: '/v1/publications/' + detail.occurrences[0].publicationId,
      headers,
    })
  ).json()
  assert.equal(pub.checkpointId, one)
  assert.equal(pub.checkpointAuthorization, 'AUTHORIZED')
  assert.equal(pub.verificationPending, false)
  assert.equal(pub.transport, 'CHECKPOINT')
  assert.equal(pub.availability, 'AVAILABLE')
  assert(!Object.hasOwn(pub, 'batchStatus'))

  assert(!JSON.stringify(detail).includes('signature'))
  await check(one, 'SATISFIED')
  tip = final = 5
  await scan.scan()
  await drain()
  await check(one, 'SATISFIED')
  await check(older, 'SATISFIED')
  const gap = (await read(future)).json()
  assert.deepEqual(gap.missingPositionRanges, [
    { firstSequence: '2', lastSequence: gap.statement.lastSequence },
  ])
  assert.equal(gap.missingPositionRangesTruncated, false)
  await check(future, 'FINALIZED_UNRESOLVED')
  tip = 6
  await scan.scan()
  await drain()
  await check(one, 'CONFLICT')
  await check(rival, 'CONFLICT')
  await check(future, 'CONFLICT')
  await check(empty, 'SATISFIED')
  await db.query(
    'UPDATE reader.chain_blocks SET canonical=false WHERE chain_id=$1 AND number=6',
    [spec.chainId],
  )
  await drain()
  await check(one, 'CONFLICT')
  await check(orphan, 'ORPHANED')
  const retained = await db.query(
    'SELECT count(*) FROM reader.checkpoint_occurrences WHERE context_id=$1',
    [ctx],
  )
  assert.equal(retained.rows[0].count, '7')
})
