import { qualifyDirect } from './qualify-direct.mjs'
import { formatApiKey } from '@blobbus/config/api-key'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import console from 'node:console'
import { join } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { privateKeyToAccount } from 'viem/accounts'
import { keccak256 } from 'viem'
import { readApplication } from '@blobbus/config/files'
import { sha256Hex } from '@blobbus/config'
import { migrateStore } from '@blobbus/db/migrations'
import { PublisherClient } from '@blobbus/sdk'
import {
  ProducerStore,
  ProducerCheckpoints,
  openProducer,
  migrateProducer,
  dispatchNext,
} from '../../demo-producer/dist/index.js'
import {
  admissionPolicy,
  defaultPolicy,
  provisionContext,
} from '../dist/policy.js'
import { provisionSender } from '../dist/sender-account.js'
import { publisherServer } from '../dist/server.js'
import { AdmissionStore } from '../dist/admission.js'
import {
  fixtureManifest,
  fixtureCommands,
  signFixture,
} from '../../demo-producer/test/a2-fixture.mjs'
import { ApiKeyAuth } from '../dist/auth.js'
const run = promisify(execFile)
const a3 = process.env.BB_QUALIFY_SCENARIO === 'A3'
const checkpoints = process.env.BB_QUALIFY_SCENARIO === 'CHECKPOINTS'
const direct = process.env.BB_QUALIFY_SCENARIO === 'DIRECT'
const a2 =
  direct || checkpoints || a3 || process.env.BB_QUALIFY_SCENARIO === 'A2'
const browserDraft = process.env.BB_QUALIFY_SCENARIO === 'JOB'
const dir = process.env.BB_DEVNET_DIR
const path = (name) => join(dir, name)
const write = (name, data) => {
  writeFileSync(path(name), data, { mode: 0o600 })
  return path(name)
}
const raw = (name) => readFileSync(path(name), 'utf8')
const read = (name) => JSON.parse(raw(name))
const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
const fixture = (name) => JSON.parse(readFileSync(new URL(name, fixtures)))
const json = (v) => JSON.stringify(v, null, 2) + '\n'
async function main() {
  assert.equal(new URL(process.env.M0_EL).hostname, '127.0.0.1')
  assert.equal(new URL(process.env.M0_CL).hostname, '127.0.0.1')
  const dep = read('manifest.json')
  const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0')),
    payer = privateKeyToAccount(raw('payer').trim())
  assert.notEqual(signer.address, payer.address)
  const appBytes = Buffer.from(
    json({
      ...(a2 ? fixtureManifest() : fixture('application.json')),
      registry: dep.registryAddress.toLowerCase(),
      chainId: dep.chainId,
    }),
  )
  const schemaDir = fileURLToPath(
    new URL('../../../packages/config/schemas/', import.meta.url),
  )
  if (existsSync(path('dispatch-app.json')))
    assert.deepEqual(
      readFileSync(path('dispatch-app.json')),
      appBytes,
      'Use a fresh devnet when changing workload',
    )
  write('dispatch-app.json', appBytes)
  const manifest = readApplication(
    path('dispatch-app.json'),
    sha256Hex(appBytes),
    schemaDir,
  )
  const config = admissionPolicy(manifest, defaultPolicy)
  const owner = new pg.Pool({ user: 'bb_qual_migrator' }),
    pool = new pg.Pool({ user: 'bb_qual_publisher' }),
    auth = new pg.Pool({ user: 'bb_qual_auth' })
  let api, proxy, sqlite
  try {
    await migrateStore(owner, 'publisher')
    await migrateStore(owner, 'control')
    const ctx = await provisionContext(
      owner,
      manifest,
      config,
      dep.firstScanBlock,
    )
    const account = await provisionSender(
      owner,
      ctx,
      payer.address.toLowerCase(),
      a3 ? '0' : '1',
      '100000000000000000',
    )
    if (!existsSync(path('dispatch-credential.json')))
      write(
        'dispatch-credential.json',
        json({
          owner: randomUUID(),
          key: randomUUID(),
          secret: randomBytes(32).toString('hex'),
        }),
      )
    const identity = read('dispatch-credential.json')
    await owner.query(
      "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES($1::uuid,$1::uuid::text,$1::uuid::text,'Qualification','disabled-test-login','{}','owner','ACTIVE') ON CONFLICT DO NOTHING",
      [identity.owner],
    )
    await owner.query(
      "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'qualified sender','local-demo') ON CONFLICT DO NOTHING",
      [
        identity.key,
        createHash('sha256')
          .update(Buffer.from(identity.secret, 'hex'))
          .digest(),
        identity.owner,
      ],
    )
    const commands = a2
      ? fixtureCommands()
      : [{ cmd: fixture('create.json'), created: BigInt(Date.now()) }]
    const producers = new Map(commands.map(({ cmd }) => [cmd.producer, cmd]))
    for (const cmd of producers.values())
      await owner.query(
        "INSERT INTO control.principal_grants VALUES($1,$2,'events:publish',$3,$4,$5) ON CONFLICT DO NOTHING",
        [
          identity.key,
          Buffer.from(manifest.appId.slice(2), 'hex'),
          Buffer.from(cmd.producer.slice(2), 'hex'),
          cmd.producerEpoch,
          cmd.serviceClass,
        ],
      )
    if (direct)
      for (const cmd of producers.values())
        await owner.query(
          "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5) ON CONFLICT DO NOTHING",
          [
            identity.key,
            Buffer.from(manifest.appId.slice(2), 'hex'),
            Buffer.from(cmd.producer.slice(2), 'hex'),
            cmd.producerEpoch,
            cmd.serviceClass,
          ],
        )
    api = publisherServer(
      new AdmissionStore(pool, ctx, manifest, config),
      new ApiKeyAuth(auth),
      100,
    )
    const endpoint = await api.listen({ host: '127.0.0.1', port: 0 })
    const client = new PublisherClient(
      endpoint,
      formatApiKey(identity.key, Buffer.from(identity.secret, 'hex')),
      manifest,
    )
    const ids = []
    if (a3) {
      const original = read('source-a2.json'),
        envelopes = read('source-envelopes.json')
      assert.equal(original.genesis, dep.genesisHash)
      assert.equal(original.applicationDigest, manifest.digest)
      assert.notEqual(original.payer, payer.address.toLowerCase())
      assert.equal(envelopes.length, 60)
      for (const e of envelopes) {
        const receipt = await client.submit(e)
        ids.push(receipt.eventId)
        await sleep(30)
      }
      assert.deepEqual(ids, original.eventIds)
    } else {
      migrateProducer(path('dispatch-producer.sqlite'))
      sqlite = openProducer(path('dispatch-producer.sqlite'))
      const local = new ProducerStore(sqlite, manifest, {
        pendingSignatureLimit: 64,
        requestedUnitsLimit: 1000000000n,
      })
      for (const { cmd, created } of commands) {
        if (browserDraft) {
          const browser = read('ui-draft.json')
          assert.equal(browser.manifestDigest, manifest.digest)
          const draft = sqlite
            .prepare(
              "SELECT lower(hex(published_event_id)) AS event_id FROM job_drafts WHERE draft_id=? AND state='PUBLISHED'",
            )
            .get(browser.draftId)
          assert.equal('0x' + draft.event_id, browser.eventId)
          ids.push(browser.eventId)
        } else ids.push(local.append(cmd, () => created))
        await local.signPending(cmd.producer, (hash) =>
          a2 ? signFixture(cmd.producer, hash) : signer.sign({ hash }),
        )
      }
      const endAdmission = Date.now() + 60000
      while (
        local.db
          .prepare("SELECT count(*) n FROM outbox WHERE state='ADMITTED'")
          .get().n < ids.length
      ) {
        assert(Date.now() < endAdmission, 'admission timeout')
        await dispatchNext(local, client)
        await sleep(15)
      }

      if (checkpoints) {
        const tips = new Map(
          commands.map(({ cmd }) => [cmd.producer + cmd.streamId, cmd]),
        )
        const source = new ProducerCheckpoints(local)
        for (const [index, cmd] of [...tips.values()].entries()) {
          await owner.query(
            'INSERT INTO control.checkpoint_grants VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
            [
              identity.key,
              Buffer.from(manifest.appId.slice(2), 'hex'),
              Buffer.from(cmd.producer.slice(2), 'hex'),
              cmd.producerEpoch,
              Buffer.from(cmd.streamId.slice(2), 'hex'),
            ],
          )
          const commandKey =
            '91000000-0000-4000-8000-' + String(index + 1).padStart(12, '0')
          source.prepare({
            commandKey,
            producer: cmd.producer,
            producerEpoch: cmd.producerEpoch,
            streamId: cmd.streamId,
          })
          const statement = await source.sign(
            commandKey,
            cmd.producer,
            (hash) => signFixture(cmd.producer, hash),
          )
          assert.equal(statement.lastSequence, '10')
          const receipt = await source.submit(commandKey, client)
          const duplicate = await source.submit(commandKey, client)
          assert.equal(duplicate.result, 'DUPLICATE')
          assert.equal(duplicate.relayOperationId, receipt.relayOperationId)
        }
      }
      if (a2)
        write(
          'signed-envelopes.json',
          json(ids.map((id) => local.signedEnvelope(id))),
        )
    }
    const id = ids[0]
    // Only the first successful eth_sendRawTransaction response is discarded. The EL really receives the bytes.
    proxy = createServer(async (req, res) => {
      try {
        const bufs = []
        for await (const chunk of req) bufs.push(chunk)
        const data = Buffer.concat(bufs),
          request = JSON.parse(data)
        const up = await globalThis.fetch(process.env.M0_EL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: data,
        })
        const reply = await up.text()
        if (
          request.method === 'eth_sendRawTransaction' &&
          JSON.parse(reply).result &&
          !existsSync(path('lost-rpc-hash'))
        ) {
          write('lost-rpc-hash', JSON.parse(reply).result)
          res.destroy()
          return
        }
        res.writeHead(up.status, { 'content-type': 'application/json' })
        res.end(reply)
      } catch {
        res.destroy()
      }
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const env = {
      ...process.env,
      BB_CONTEXT_ID: ctx,
      BB_SIGNER_ACCOUNT_ID: account,
      BB_APP_MANIFEST_FILE: path('dispatch-app.json'),
      BB_APP_MANIFEST_SHA256: manifest.digest,
      BB_SCHEMA_DIR: schemaDir,
      BB_ADMISSION_POLICY_FILE: write(
        'dispatch-policy.json',
        json(defaultPolicy),
      ),
      BB_DEPLOYMENT_MANIFEST_FILE: path('manifest.json'),
      BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(
        readFileSync(path('manifest.json')),
      ),
      BB_EL_URL_FILE: write(
        'dispatch-el-url',
        'http://127.0.0.1:' + proxy.address().port,
      ),
      BB_CL_URL_FILE: write('dispatch-cl-url', process.env.M0_CL),
      BB_PAYER_KEY_FILE: path('payer'),
      BB_RPC_SOURCE_ID: 'qualified-electra',
      BB_PUBLISHER_DB_URL_FILE: write(
        'dispatch-pg-url',
        'postgresql://bb_qual_publisher@localhost/postgres?host=' +
          encodeURIComponent(process.env.PGHOST),
      ),
      BB_DISPATCH_FEES_FILE: write(
        'dispatch-fees.json',
        json({
          maxFeePerGas: '5000000000',
          maxPriorityFeePerGas: '1000000000',
          maxFeePerBlobGas: '1000000000',
          maxGasLimit: a3 ? '5000000' : '1000000',
          ...(a3 ? { requiredTransport: 'CALLDATA' } : {}),
          gasMarginBps: '12000',
          relayCheckpoints: checkpoints,
        }),
      ),
    }
    const finishDirect = direct
      ? await qualifyDirect({
          env,
          payer: payer.address.toLowerCase(),
          endpoint,
          bearer: formatApiKey(
            identity.key,
            Buffer.from(identity.secret, 'hex'),
          ),
          write,
          path,
          ids,
        })
      : null
    const trace = existsSync(path('dispatch-trace.json'))
      ? read('dispatch-trace.json')
      : []
    const end = Date.now() + 18 * 60000
    for (;;) {
      if (Date.now() > end) throw Error('FINALITY_TIMEOUT')
      try {
        const { stdout } = await run(
          process.execPath,
          [
            fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
            'dispatch-tick',
          ],
          { env, timeout: 45000 },
        )
        const { state } = JSON.parse(stdout)
        if (trace.at(-1)?.state !== state) {
          trace.push({ state, at: new Date().toISOString() })
          write('dispatch-trace.json', json(trace))
        }
      } catch (error) {
        if (!['HEAD_CHANGED', 'STALE_QUOTE'].includes(error.stderr?.trim()))
          throw Error(
            'TICK_FAILED ' +
              (error.stderr?.trim().match(/^[A-Z_]+$/)?.[0] ?? ''),
          )
      }
      const {
        rows: [f],
      } = await pool.query(
        `SELECT f.resolution,t.tx_hash,t.raw_transaction,t.network_bytes,t.state,b.batch_hash,b.byte_length,b.transport,f.account_nonce,
        r.block_hash,r.block_number,r.gas_used,r.gas_price,r.blob_gas_used,r.blob_gas_price,r.actual_wei,r.finalized,
        q.state AS queue_state,sb.reserved_wei,sb.finalized_wei FROM publisher.nonce_families f
        JOIN publisher.tx_attempts t ON t.family_id=f.id JOIN publisher.batches b ON b.id=f.batch_id JOIN publisher.queue_items q ON q.batch_id=b.id
        JOIN publisher.sender_budgets sb ON sb.context_id=b.context_id AND sb.account_id=f.signer_account_id
        LEFT JOIN publisher.receipt_observations r ON r.attempt_id=t.id AND r.canonical WHERE q.context_id=$1 AND q.event_id=$2`,
        [ctx, Buffer.from(id.slice(2), 'hex')],
      )
      if (a2) {
        const settled = await pool.query(
          "SELECT count(*) FROM publisher.queue_items WHERE context_id=$1 AND state='SETTLED'",
          [ctx],
        )
        if (Number(settled.rows[0].count) === ids.length) {
          const relayReceipts = (
            await pool.query(
              `SELECT '0x'||encode(j.checkpoint_id,'hex') AS checkpoint_id,j.id AS relay_operation_id,
            f.account_nonce,'0x'||encode(t.tx_hash,'hex') tx_hash,r.block_number,r.actual_wei
            FROM publisher.checkpoint_relay_jobs j JOIN publisher.nonce_families f ON f.checkpoint_operation_id=j.id JOIN publisher.tx_attempts t ON t.family_id=f.id
            JOIN publisher.receipt_observations r ON r.attempt_id=t.id WHERE j.context_id=$1 AND r.canonical AND r.finalized AND f.resolution='FINAL_SUCCESS' ORDER BY f.account_nonce`,
              [ctx],
            )
          ).rows
          if (checkpoints && relayReceipts.length !== 6) {
            await sleep(1000)
            continue
          }
          const { rows: transactions } = await pool.query(
            `SELECT b.transport,b.message_count AS record_count,r.block_number,encode(tx.tx_hash,'hex') tx_hash,
            encode(b.batch_hash,'hex') batch_hash,r.actual_wei FROM publisher.batches b JOIN publisher.nonce_families n ON n.batch_id=b.id
            JOIN publisher.tx_attempts tx ON tx.family_id=n.id JOIN publisher.receipt_observations r ON r.attempt_id=tx.id
            WHERE b.context_id=$1 AND r.canonical AND r.finalized AND n.resolution='FINAL_SUCCESS' ORDER BY r.block_number`,
            [ctx],
          )
          assert.equal(
            transactions.reduce((n, t) => n + Number(t.record_count), 0),
            60,
          )
          assert(
            transactions.every(
              (t) => t.transport === (a3 ? 'CALLDATA' : 'BLOB'),
            ),
          )
          const {
            rows: [budget],
          } = await pool.query(
            'SELECT reserved_wei,finalized_wei FROM publisher.sender_budgets WHERE context_id=$1',
            [ctx],
          )
          assert.equal(budget.reserved_wei, '0')
          assert.equal(
            [...transactions, ...relayReceipts].reduce(
              (n, t) => n + BigInt(t.actual_wei),
              0n,
            ),
            BigInt(budget.finalized_wei),
          )
          write(
            a3 ? 'publisher-a3.json' : 'publisher-a2.json',
            json({
              genesis: dep.genesisHash,
              registry: dep.registryAddress,
              chainId: dep.chainId,
              applicationDigest: manifest.digest,
              payer: payer.address.toLowerCase(),
              admissionCount: ids.length,
              eventIds: ids,
              transactions,
              ...(checkpoints ? { relayReceipts } : {}),
              finalizedWei: budget.finalized_wei,
            }),
          )
          console.log(
            'Verified 60 settled durable admissions and finalized Registry receipts',
          )
          if (finishDirect) await finishDirect()
          break
        }
      } else if (f?.resolution === 'FINAL_SUCCESS') {
        assert.equal(f.state, 'FINALIZED')
        assert.equal(f.queue_state, 'SETTLED')
        assert(f.finalized)
        assert.equal(f.account_nonce, '1')
        assert.equal(f.reserved_wei, '0')
        assert.equal(f.actual_wei, f.finalized_wei)
        assert.equal(keccak256(f.raw_transaction), raw('lost-rpc-hash'))
        const { rows: ledger } = await pool.query(
          'SELECT kind,amount_wei FROM publisher.budget_ledger WHERE context_id=$1 ORDER BY created_at,id',
          [ctx],
        )
        assert.deepEqual(
          ledger.map((r) => r.kind),
          ['RESERVE', 'RELEASE', 'ACTUAL'],
        )
        const { rows: observations } = await pool.query(
          'SELECT source_id,outcome FROM publisher.tx_send_observations',
        )
        assert(observations.some((r) => r.outcome === 'UNKNOWN'))
        write(
          'publisher-dispatch.json',
          json({
            chainId: dep.chainId,
            genesis: dep.genesisHash,
            registry: dep.registryAddress,
            applicationDigest: manifest.digest,
            eventId: id,
            batchHash: '0x' + f.batch_hash.toString('hex'),
            byteLength: f.byte_length,
            transport: f.transport,
            txHash: raw('lost-rpc-hash'),
            accountNonce: f.account_nonce,
            networkBytesSha256: sha256Hex(f.network_bytes),
            blockNumber: f.block_number,
            blockHash: '0x' + f.block_hash.toString('hex'),
            queueState: f.queue_state,
            finality: f.state,
            gasUsed: f.gas_used,
            gasPrice: f.gas_price,
            blobGasUsed: f.blob_gas_used,
            blobGasPrice: f.blob_gas_price,
            actualWei: f.actual_wei,
            observations,
            ledger,
            trace,
          }),
        )
        console.log(
          'Verified FINALIZED receipt, SETTLED queue and actual debit',
        )
        break
      }
      await sleep(f?.resolution === 'MINED_SUCCESS' ? 10000 : 1000)
    }
  } finally {
    if (proxy) await new Promise((resolve) => proxy.close(resolve))
    if (sqlite) sqlite.close()
    if (api) await api.close()
    await Promise.all([pool.end(), owner.end(), auth.end()])
  }
}
main().catch((error) => {
  process.stderr.write(
    (/^TICK_FAILED [A-Z_]*$/.test(error.message)
      ? error.message
      : 'QUALIFICATION_FAILED') +
      ' ' +
      (error.stack?.match(/qualify-dispatch\.mjs:\d+:\d+/)?.[0] ?? '') +
      '\n',
  )
  process.exitCode = 1
})
