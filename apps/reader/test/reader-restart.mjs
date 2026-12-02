// Crash recovery at the scanner transaction boundary, including a pre-final reorg.
// Only the EL/CL responses are fixtures. The worker and its PostgreSQL role are the runtime ones.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import pg from 'pg'
import {
  bytesToHex,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  numberToHex,
} from 'viem'
import { publicationAbi, publicationEvents } from '@blobbus/chain'
import { sha256Hex, verifyEnvelope } from '@blobbus/config'
import { migrateStore } from '@blobbus/db/migrations'
import { reencodeDecodedBatch } from '@blobbus/protocol'
import { restartWorker } from '../../../scripts/test/restart-worker.mjs'
import { provisionReader } from '../dist/scanner.js'
import { events, manifest, root } from '../../demo-consumer/test/support.mjs'
import { testDatabaseUrl } from '../../../packages/db/test/connection.mjs'

const hash = (n) => '0x' + n.toString(16).padStart(64, '0')
async function publication(event, height, blockHash) {
  const checked = await verifyEnvelope(event, manifest)
  assert.equal(checked.valid, true)
  const { record, context, eventId } = checked.event
  const batch = reencodeDecodedBatch({ ...context, records: [record] })
  const txHash = hash(600 + height)
  const log = {
    address: event.registry,
    blockNumber: numberToHex(height),
    blockHash,
    transactionHash: txHash,
    transactionIndex: '0x0',
    logIndex: '0x0',
    removed: false,
    topics: encodeEventTopics({
      abi: publicationEvents,
      eventName: 'CalldataBatchPublished',
      args: {
        appId: event.appId,
        batchHash: keccak256(batch),
        publisher: event.producer,
      },
    }),
    data: encodeAbiParameters(
      [{ type: 'uint16' }, { type: 'uint32' }, { type: 'uint32' }],
      [1, batch.length, 1],
    ),
  }
  const tx = {
    hash: txHash,
    from: event.producer,
    to: event.registry,
    blockHash,
    blockNumber: log.blockNumber,
    transactionIndex: '0x0',
    input: encodeFunctionData({
      abi: publicationAbi,
      functionName: 'publishCalldata',
      args: [event.appId, 1, 1, bytesToHex(batch)],
    }),
  }
  const receipt = {
    transactionHash: txHash,
    from: event.producer,
    to: event.registry,
    blockHash,
    blockNumber: log.blockNumber,
    transactionIndex: '0x0',
    status: '0x1',
    logs: [log],
  }
  return { log, tx, receipt, eventId, height }
}

test(
  'T-NFR-003 reader resumes past its retained final anchor, orphans a pre-final block and verifies the replacement range before readiness',
  { timeout: 90000 },
  async (t) => {
    const owner = new pg.Pool({ user: 'bb_test_migrator' }),
      db = new pg.Pool({ user: 'bb_test_reader' })
    t.after(() => Promise.all([owner.end(), db.end()]))
    await migrateStore(owner, 'reader')
    const ctx = await provisionReader(owner, manifest, '1')
    const old = hash(102),
      replacement = hash(202),
      head3 = hash(103)
    const blocks = [hash(100), hash(101), old, head3]
    const publications = [
      await publication(events[0], 1, blocks[1]),
      await publication(events[6], 3, head3),
    ]
    let tip = 2,
      final = 1,
      restarted = false,
      beganCatchup = false
    const inRange = Promise.withResolvers(),
      afterRewind = Promise.withResolvers(),
      releaseFirst = Promise.withResolvers(),
      releaseSecond = Promise.withResolvers()
    const restartedRanges = []
    const code = '0x6000'
    const rpc = async (method, params) => {
      switch (method) {
        case 'eth_chainId':
          return numberToHex(manifest.domain.chainId)
        case 'eth_getCode':
          return code
        case 'eth_getBlockByNumber': {
          const tag = params[0],
            n =
              tag === 'latest'
                ? tip
                : tag === 'finalized'
                  ? final
                  : Number(BigInt(tag))
          return n > tip
            ? null
            : {
                number: numberToHex(n),
                hash: blocks[n],
                parentHash: blocks[n - 1] ?? hash(0),
                timestamp: numberToHex(1700000000 + n),
              }
        }
        case 'eth_getTransactionReceipt':
          return (
            publications.find((p) => p.tx.hash === params[0])?.receipt ?? null
          )
        case 'eth_getTransactionByHash':
          return publications.find((p) => p.tx.hash === params[0])?.tx ?? null
        case 'eth_getLogs': {
          const f = params[0],
            from = Number(BigInt(f.fromBlock)),
            to = Number(BigInt(f.toBlock))
          if (restarted) restartedRanges.push([from, to])
          if (to === 3 && !restarted) {
            inRange.resolve()
            await releaseFirst.promise
          } else if (to === 3 && restarted && !beganCatchup) {
            beganCatchup = true
            afterRewind.resolve()
            await releaseSecond.promise
          }
          return publications
            .filter(
              (p) =>
                p.height >= from &&
                p.height <= to &&
                (Array.isArray(f.topics[0])
                  ? f.topics[0]
                  : [f.topics[0]]
                ).includes(p.log.topics[0]),
            )
            .map((p) => p.log)
        }
        default:
          throw Error('Unexpected fixture method ' + method)
      }
    }
    const server = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && req.url === '/eth/v2/beacon/blocks/head') {
        res.end(
          JSON.stringify({
            version: 'electra',
            execution_optimistic: false,
            data: {
              message: {
                body: {
                  execution_payload: {
                    block_number: String(tip),
                    block_hash: blocks[tip],
                  },
                },
              },
            },
          }),
        )
        return
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { id, method, params } = JSON.parse(Buffer.concat(chunks))
      try {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: await rpc(method, params),
          }),
        )
      } catch {
        res.writeHead(500).end()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const workers = []
    t.after(async () => {
      releaseFirst.resolve()
      releaseSecond.resolve()
      for (const worker of workers) await worker.close()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    })
    const file = async (name, value) => {
      const f = join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, name)
      await writeFile(f, value, { mode: 0o600, flag: 'wx' })
      return f
    }
    const endpoint = await file(
      'reader-endpoint',
      'http://127.0.0.1:' + server.address().port,
    )
    const deployment = JSON.stringify({
      chainId: String(manifest.domain.chainId),
      genesisHash: blocks[0],
      registryAddress: manifest.domain.verifyingContract,
      firstScanBlock: '1',
      deploymentBlockNumber: '1',
      deploymentBlockHash: blocks[1],
      runtimeBytecodeHash: keccak256(code),
      activeFork: 'electra',
      wrapper: 'EIP-4844 v0',
    })
    const env = {
      BB_APP_MANIFEST_FILE: fileURLToPath(new URL('application.json', root)),
      BB_APP_MANIFEST_SHA256: manifest.digest,
      BB_SCHEMA_DIR: fileURLToPath(
        new URL('../../../packages/config/schemas/', import.meta.url),
      ),
      BB_READER_DB_URL_FILE: await file(
        'reader.url',
        testDatabaseUrl('bb_test_reader'),
      ),
      BB_READER_CONTEXT_ID: ctx,
      BB_EL_URL_FILE: endpoint,
      BB_CL_URL_FILE: endpoint,
      BB_RPC_SOURCE_ID: 'reader-restart-fixture',
      BB_DEPLOYMENT_MANIFEST_FILE: await file('deployment.json', deployment),
      BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(Buffer.from(deployment)),
    }
    const start = () => {
      const w = restartWorker(
        new URL('../dist/cli.js', import.meta.url),
        'worker',
        env,
      )
      workers.push(w)
      return w
    }
    const cursor = async () =>
      (
        await db.query(
          "SELECT last_number,finalized_number,encode(finalized_hash,'hex') tip,halted_reason FROM reader.scan_cursors WHERE context_id=$1",
          [ctx],
        )
      ).rows[0]
    const prefix = async () =>
      (
        await db.query(
          "SELECT finalized_sequence,encode(finalized_tip,'hex') tip FROM reader.lane_projections p JOIN reader.lanes l ON l.id=p.lane_pk WHERE context_id=$1",
          [ctx],
        )
      ).rows
    const first = start()
    await first.observe(first.ready)
    const original = await cursor()
    assert.deepEqual(original, {
      last_number: '2',
      finalized_number: '1',
      tip: blocks[1].slice(2),
      halted_reason: null,
    })
    assert.deepEqual(await prefix(), [
      { finalized_sequence: '1', tip: publications[0].eventId.slice(2) },
    ])
    tip = 3
    await first.observe(inRange.promise)
    const begin = performance.now()
    first.child.kill('SIGKILL')
    assert.deepEqual(await first.exit, [null, 'SIGKILL'])
    assert.deepEqual(await cursor(), original)
    blocks[2] = replacement
    final = 3
    restarted = true
    releaseFirst.resolve()
    const second = start()
    await second.observe(afterRewind.promise)
    assert.equal(second.announced(), false)
    assert.deepEqual(await cursor(), { ...original, last_number: '1' })
    releaseSecond.resolve()
    const readyMs = (await second.observe(second.ready)) - begin
    const end = await cursor()
    assert.deepEqual(end, {
      last_number: '3',
      finalized_number: '3',
      tip: head3.slice(2),
      halted_reason: null,
    })
    assert.deepEqual(await prefix(), [
      { finalized_sequence: '2', tip: publications[1].eventId.slice(2) },
    ])
    const blockStates = (
      await db.query(
        "SELECT encode(block_hash,'hex') hash,canonical,finalized FROM reader.chain_blocks WHERE chain_id=$1 AND number=2 ORDER BY canonical",
        [manifest.domain.chainId],
      )
    ).rows
    assert.deepEqual(blockStates, [
      { hash: old.slice(2), canonical: false, finalized: false },
      { hash: replacement.slice(2), canonical: true, finalized: true },
    ])
    assert(
      restartedRanges.length >= 2 &&
        restartedRanges.every(([from, to]) => from === 2 && to === 3),
    )
    const continuedMs = performance.now() - begin
    assert(continuedMs <= 60000)
    second.child.kill('SIGTERM')
    assert.deepEqual(await second.exit, [0, null])
    const report = {
      test: 'T-NFR-003',
      scope: 'reader scan, verification and lane projection',
      source:
        'controlled loopback EL/CL, signed BB-1 calldata, restricted PostgreSQL role',
      fault:
        'SIGKILL during eth_getLogs for block 3 after scan commit for block 2',
      entry: 'apps/reader/dist/cli.js worker',
      readyMs,
      continuedMs,
      limitMs: 60000,
      original,
      restartedRanges,
      end,
      blockStates,
      eventIds: publications.map((p) => p.eventId),
      finalizedSequence: '2',
    }
    if (process.env.BB_READER_RESTART_EVIDENCE)
      await writeFile(
        process.env.BB_READER_RESTART_EVIDENCE,
        JSON.stringify(report, null, 2) + '\n',
        { flag: 'wx' },
      )
    t.diagnostic(JSON.stringify({ readyMs, continuedMs }))
  },
)
