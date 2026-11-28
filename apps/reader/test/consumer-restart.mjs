// T-NFR-003, consumer component. Retained chain observation is a fixture.
// The reader verifies the actual calldata and signatures and serves the real lease/ACK API.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { fork } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import test from 'node:test'
import { clearTimeout, setTimeout } from 'node:timers'
import { fileURLToPath, URL } from 'node:url'
import pg from 'pg'
import { bytesToHex, encodeFunctionData, keccak256 } from 'viem'
import { formatApiKey } from '@blobbus/config/api-key'
import { verifyEnvelope } from '@blobbus/config'
import { publicationAbi } from '@blobbus/chain'
import { reencodeDecodedBatch } from '@blobbus/protocol'
import { migrateStore } from '@blobbus/db/migrations'
import { provisionReader } from '../dist/scanner.js'
import { verifyNext } from '../dist/verifier-store.js'
import { projectNext } from '../dist/projections.js'
import { createSubscription } from '../dist/subscriptions.js'
import { deliveryServer } from '../dist/delivery-api.js'
import { events, manifest, root } from '../../demo-consumer/test/support.mjs'
import {
  migrateConsumer,
  openConsumer,
} from '../../demo-consumer/dist/index.js'

const bytes = (hex) => Buffer.from(hex.slice(2), 'hex')
async function retain(db, ctx) {
  const records = []
  for (const envelope of [events[0], events[6]]) {
    const result = await verifyEnvelope(envelope, manifest)
    assert.equal(result.valid, true)
    records.push(result.event)
  }
  const batch = reencodeDecodedBatch({
    ...records[0].context,
    records: records.map((r) => r.record),
  })
  const block = '0x' + '32'.repeat(32),
    hash = '0x' + '45'.repeat(32)
  const chain = manifest.domain.chainId
  await db.query(
    "INSERT INTO reader.chain_blocks VALUES($1,$2,1,$3,100,'retained-fixture',true,true)",
    [chain, bytes(block), Buffer.alloc(32)],
  )
  await db.query(
    "INSERT INTO reader.finality_anchors(context_id,number,block_hash,source_id) VALUES($1,1,$2,'retained-fixture')",
    [ctx, bytes(block)],
  )
  const pub = await db.query(
    `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    VALUES($1,$2,$3,$4,0,0,'CALLDATA',$5,'{}','',$6,true,true) RETURNING id`,
    [
      ctx,
      chain,
      bytes(block),
      bytes(hash),
      bytes(events[0].producer),
      {
        appId: manifest.appId,
        messageCount: 2,
        codecVersion: 1,
        batchHash: keccak256(batch),
        byteLength: batch.length,
      },
    ],
  )
  await db.query(
    "INSERT INTO reader.retrieval_jobs(publication_id,state) VALUES($1,'PENDING')",
    [pub.rows[0].id],
  )
  await db.query(
    "INSERT INTO reader.publication_contents(publication_id,availability) VALUES($1,'UNKNOWN')",
    [pub.rows[0].id],
  )
  const rpc = async (method, args) => {
    assert.equal(method, 'eth_getTransactionByHash')
    assert.deepEqual(args, [hash])
    return {
      hash,
      from: events[0].producer,
      to: manifest.domain.verifyingContract,
      transactionIndex: '0x0',
      blockHash: block,
      blockNumber: '0x1',
      input: encodeFunctionData({
        abi: publicationAbi,
        functionName: 'publishCalldata',
        args: [manifest.appId, 1, 2, bytesToHex(batch)],
      }),
    }
  }
  assert.equal(
    (
      await verifyNext(
        db,
        ctx,
        manifest,
        rpc,
        () => assert.fail('unexpected CL'),
        'retained-fixture',
      )
    ).state,
    'VALID',
  )
  assert.equal((await projectNext(db, ctx)).finalizedSequence, '2')
  return records.map((row) => row.eventId)
}

test(
  'T-NFR-003 restarted consumer reconciles a committed remote ACK and applies the next sequence before ready',
  { timeout: 90000 },
  async (t) => {
    const owner = new pg.Pool({ user: 'bb_test_migrator' }),
      db = new pg.Pool({ user: 'bb_test_reader' }),
      auth = new pg.Pool({ user: 'bb_test_intake_auth' })
    t.after(() => Promise.all([owner.end(), db.end(), auth.end()]))
    await migrateStore(owner, 'reader')
    await migrateStore(owner, 'control')
    const ctx = await provisionReader(owner, manifest, '1')
    const eventIds = await retain(db, ctx)
    const sub = await createSubscription(db, ctx, {
      appId: manifest.appId,
      name: 'restart',
      start: { mode: 'earliest' },
    })
    const key = randomUUID(),
      secret = randomBytes(32)
    await owner.query(
      "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1,'restart','restart','Restart fixture','unused','{}','operator','ACTIVE')",
      [key],
    )
    await owner.query(
      "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$1,'restart','local-demo')",
      [key, createHash('sha256').update(secret).digest()],
    )
    await owner.query(
      "INSERT INTO control.delivery_grants VALUES($1,$2,$3,'deliveries:consume'),($1,$2,$3,'payload:read')",
      [key, bytes(manifest.appId), sub],
    )
    const api = deliveryServer(db, auth, ctx, manifest.appId)
    const firstAck = Promise.withResolvers(),
      release = Promise.withResolvers()
    const receipts = []
    api.addHook('onSend', async (req, res, payload) => {
      if (req.url.endsWith('/ack') && res.statusCode === 200) {
        const receipt = JSON.parse(payload)
        receipts.push({
          deliveryId: receipt.deliveryId,
          result: receipt.result,
          sequence: receipt.laneCursor.sequence,
        })
        if (receipts.length === 1) {
          firstAck.resolve()
          await release.promise
        }
      }
      return payload
    })
    const origin = await api.listen({ host: '127.0.0.1', port: 0 })
    const dir = process.env.PGHOST
    const file = join(dir, 'consumer-api.key')
    await writeFile(file, formatApiKey(key, secret), { mode: 0o600 })
    const path = join(dir, 'consumer.sqlite')
    migrateConsumer(path)
    const observer = openConsumer(path)
    const env = {
      BB_SUPERVISED: '1',
      BB_CONSUMER_SQLITE: path,
      BB_SUBSCRIPTION_ID: sub,
      BB_CONSUMER_ID: randomUUID(),
      BB_CONSUMER_CAPACITY: '1',
      BB_CONSUMER_API_KEY_FILE: file,
      BB_READER_ORIGIN: origin,
      BB_APP_MANIFEST_FILE: fileURLToPath(new URL('application.json', root)),
      BB_APP_MANIFEST_SHA256: manifest.digest,
      BB_SCHEMA_DIR: fileURLToPath(
        new URL('../../../packages/config/schemas/', import.meta.url),
      ),
    }
    const children = []
    t.after(async () => {
      release.resolve()
      for (const { child, exit } of children) {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
        await exit
      }
      observer.close()
      await api.close()
    })
    function start() {
      const child = fork(
        fileURLToPath(
          new URL('../../demo-consumer/dist/cli.js', import.meta.url),
        ),
        ['worker'],
        { env, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      )
      let diagnostic = ''
      child.stderr.on('data', (data) => {
        diagnostic += data.toString()
      })
      const ready = Promise.withResolvers()
      child.on('message', (m) => {
        if (m.state === 'RUNNING') ready.resolve(performance.now())
      })
      const exit = once(child, 'exit')
      children.push({ child, exit })
      const observe = (value) =>
        Promise.race([
          value,
          exit.then(() => {
            throw Error(
              'Worker exited before milestone: ' + diagnostic.slice(-200),
            )
          }),
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(Error('RTO exceeded')), 60000)
            timer.unref()
            value.then(
              () => clearTimeout(timer),
              () => clearTimeout(timer),
            )
          }),
        ])
      return { child, exit, ready: ready.promise, observe }
    }
    const inbox = () =>
      observer
        .prepare(
          'SELECT lower(hex(event_id)) AS id,local_commit_id,sequence FROM inbox ORDER BY sequence_sort',
        )
        .all()
    const cursor = async () =>
      (
        await db.query(
          'SELECT last_acked_sequence FROM reader.subscription_lane_cursors WHERE subscription_id=$1',
          [sub],
        )
      ).rows[0].last_acked_sequence
    const first = start()
    await first.observe(firstAck.promise)
    const [retained] = inbox()
    assert.equal('0x' + retained.id, eventIds[0])
    assert.equal(
      observer.prepare('SELECT state FROM ack_outbox').get().state,
      'PENDING',
    )
    assert.equal(await cursor(), '1')
    const startMs = performance.now()
    first.child.kill('SIGKILL')
    assert.deepEqual(await first.exit, [null, 'SIGKILL'])
    release.resolve()
    const second = start()
    const readyMs = (await second.observe(second.ready)) - startMs
    const after = inbox()
    assert.deepEqual(
      after.map((r) => '0x' + r.id),
      eventIds,
    )
    assert.deepEqual(after[0], retained)
    assert.deepEqual(
      observer
        .prepare('SELECT state FROM jobs')
        .all()
        .map((r) => r.state),
      ['STARTED'],
    )
    assert.equal(
      observer.prepare('SELECT last_sequence FROM local_cursors').get()
        .last_sequence,
      '2',
    )
    assert.equal(
      observer
        .prepare("SELECT count(*) n FROM ack_outbox WHERE state='ACKNOWLEDGED'")
        .get().n,
      2,
    )
    assert.equal(await cursor(), '2')
    assert.deepEqual(
      receipts.map((r) => r.result),
      ['ACKNOWLEDGED', 'ALREADY_ACKNOWLEDGED', 'ACKNOWLEDGED'],
    )
    assert.equal(receipts[1].deliveryId, receipts[0].deliveryId)
    const continuedMs = performance.now() - startMs
    assert(continuedMs <= 60000)
    second.child.kill('SIGTERM')
    assert.deepEqual(await second.exit, [0, null])
    const report = {
      test: 'T-NFR-003',
      scope: 'consumer worker with healthy SQLite and PostgreSQL reader',
      chainSource: 'retained finalized calldata fixture',
      fault: 'SIGKILL after reader ACK commit, before local receipt',
      entry: 'apps/demo-consumer/dist/cli.js worker',
      readyMs,
      continuedMs,
      limitMs: 60000,
      eventIds,
      retainedCommitId: retained.local_commit_id,
      receipts,
      localJob: 'STARTED',
      localCursor: '2',
      remoteCursor: '2',
      jobRows: 1,
    }
    if (process.env.BB_CONSUMER_RESTART_EVIDENCE)
      await writeFile(
        process.env.BB_CONSUMER_RESTART_EVIDENCE,
        JSON.stringify(report, null, 2) + '\n',
        { flag: 'wx' },
      )
    t.diagnostic(JSON.stringify({ readyMs, continuedMs }))
  },
)
