// T-CHAIN-011. A disposable Geth process accepts RPC only through its private Unix socket.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { readFile, writeFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { URL, fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { load } from 'js-yaml'
import {
  bytesToHex,
  createPublicClient,
  encodeDeployData,
  encodeFunctionData,
} from 'viem'
import { ipc } from 'viem/node'
import { privateKeyToAccount } from 'viem/accounts'
import { sha256Hex, verifyEnvelope } from '@blobbus/config'
import { readApplication } from '@blobbus/config/files'
import { migrateStore } from '@blobbus/db/migrations'
import { encodeBatch } from '@blobbus/protocol'
import { HeaderScanner, provisionReader } from '../dist/scanner.js'
import { verifyNext } from '../dist/verifier-store.js'

const root = new URL('../../../', import.meta.url)
const readJson = async (path) =>
  JSON.parse(await readFile(new URL(path, root), 'utf8'))
const exec = promisify(execFile)

test(
  'Registry logs from construction and relaying remain unsupported while the same direct batch verifies',
  { timeout: 120000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bb-relay-'))
    const config = await readFile(new URL('infra/m0/devnet.yaml', root), 'utf8')
    const participant = load(config).participants.find((node) => node.el_type === 'geth')
    assert.ok(participant, 'M0 must configure a Geth participant')
    const image = participant.el_image
    assert.match(image, /^[a-z0-9][a-z0-9./_:-]*@sha256:[0-9a-f]{64}$/)
    let container, socket
    t.after(async () => {
      try {
        socket?.close()
        if (container) await exec('docker', ['rm', '-f', container])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
    container = (
      await exec('docker', [
        'run',
        '-d',
        '--rm',
        '--network',
        'none',
        '--user',
        process.getuid() + ':' + process.getgid(),
        '-v',
        dir + ':/socket',
        image,
        '--dev',
        '--datadir',
        '/tmp/test-geth',
        '--ipcpath',
        '/socket/geth.ipc',
      ])
    ).stdout.trim()
    const path = join(dir, 'geth.ipc')
    for (let attempt = 0; ; attempt++) {
      try {
        if ((await stat(path)).isSocket()) break
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      assert(attempt < 80, 'Geth IPC socket did not become ready')
      await delay(100)
    }
    const el = createPublicClient({
      transport: ipc(path, { retryCount: 0, reconnect: false, timeout: 5000 }),
      pollingInterval: 200,
    })
    socket = await el.transport.getRpcClient()
    const rpc = (method, params) => el.request({ method, params })
    const [from] = await rpc('eth_accounts', [])
    const send = async (data, to) => {
      const hash = await rpc('eth_sendTransaction', [
        { from, to, data, gas: '0x500000' },
      ])
      const receipt = await el.waitForTransactionReceipt({
        hash,
        timeout: 20000,
      })
      assert.equal(receipt.status, 'success')
      return receipt
    }
    const registry = await readJson(
      'contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json',
    )
    const relay = await readJson(
      'contracts/out/PublicationRelay.sol/PublicationRelay.json',
    )
    const deployed = await send(registry.bytecode.object)
    const registryAddress = deployed.contractAddress.toLowerCase()
    const spec = await readJson('fixtures/gpu-v1/application.json')
    spec.chainId = String(await el.getChainId())
    spec.registry = registryAddress
    const bytes = Buffer.from(JSON.stringify(spec))
    const appFile = join(dir, 'application.json')
    await writeFile(appFile, bytes)
    const manifest = readApplication(
      appFile,
      sha256Hex(bytes),
      fileURLToPath(new URL('packages/config/schemas/', root)),
    )
    const signed = {
      ...(await readJson('fixtures/gpu-v1/event.json')),
      registry: spec.registry,
      chainId: spec.chainId,
    }
    delete signed.expectedEventId
    const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0'))
    const unsigned = await verifyEnvelope(signed, manifest)
    assert.equal(unsigned.reason, 'INVALID_SIGNATURE')
    signed.signature = await signer.sign({ hash: unsigned.eventId })
    const verified = await verifyEnvelope(signed, manifest)
    assert(verified.valid)
    const batch = bytesToHex(
      encodeBatch(verified.event.context, [verified.event]),
    )
    const args = [registryAddress, spec.appId, batch]
    const created = await send(
      encodeDeployData({
        abi: relay.abi,
        bytecode: relay.bytecode.object,
        args,
      }),
    )
    const viaRelay = await send(
      encodeFunctionData({ abi: relay.abi, functionName: 'relay', args }),
      created.contractAddress,
    )
    const direct = await send(
      encodeFunctionData({
        abi: registry.abi,
        functionName: 'publishCalldata',
        args: [spec.appId, 1, 1, batch],
      }),
      registryAddress,
    )
    assert.equal(created.to, null)
    assert.equal(
      viaRelay.to.toLowerCase(),
      created.contractAddress.toLowerCase(),
    )
    for (const r of [created, viaRelay, direct]) {
      assert.equal(r.logs.length, 1)
      assert.equal(r.logs[0].address.toLowerCase(), registryAddress)
      assert.equal(r.logs[0].topics[2], direct.logs[0].topics[2])
    }
    const owner = new pg.Pool({ user: 'bb_test_migrator' }),
      db = new pg.Pool({ user: 'bb_test_reader' })
    t.after(() => Promise.all([db.end(), owner.end()]))
    await migrateStore(owner, 'reader')
    const ctx = await provisionReader(
      owner,
      manifest,
      String(deployed.blockNumber),
    )
    const methods = new Set()
    const source = (method, params) => {
      methods.add(method)
      return rpc(method, params)
    }
    await new HeaderScanner(db, ctx, manifest, source, 'geth-unix').scan()
    const verify = () =>
      verifyNext(
        db,
        ctx,
        manifest,
        source,
        () => assert.fail('Unexpected consensus query for calldata'),
        'geth-unix',
      )
    assert.equal((await verify()).state, 'VALID')
    assert.equal((await verify()).state, 'IDLE')
    const { rows } = await db.query(
      `SELECT '0x'||encode(p.tx_hash,'hex') AS tx,'0x'||encode(p.publisher,'hex') AS publisher,p.direct_call,j.state,j.last_reason,
    pc.availability,pc.structure_status,(SELECT count(*)::int FROM reader.event_occurrences o WHERE o.publication_id=p.id) AS records
    FROM reader.publications p JOIN reader.chain_blocks b USING(chain_id,block_hash) JOIN reader.retrieval_jobs j ON j.publication_id=p.id
    JOIN reader.publication_contents pc ON pc.publication_id=p.id WHERE p.context_id=$1 ORDER BY b.number,p.log_index`,
      [ctx],
    )
    assert.deepEqual(
      rows.map((r) => r.tx),
      [
        created.transactionHash,
        viaRelay.transactionHash,
        direct.transactionHash,
      ],
    )
    for (const r of rows.slice(0, 2)) {
      assert.equal(r.publisher, created.contractAddress.toLowerCase())
      assert.equal(r.direct_call, false)
      assert.equal(r.state, 'UNSUPPORTED')
      assert.equal(r.last_reason, 'UNSUPPORTED_INTERNAL_CALL')
      assert.equal(r.availability, 'UNKNOWN')
      assert.equal(r.structure_status, null)
      assert.equal(r.records, 0)
    }
    assert.equal(rows[2].publisher, from.toLowerCase())
    assert.equal(rows[2].direct_call, true)
    assert.equal(rows[2].records, 1)
    assert.equal(rows[2].structure_status, 'VALID')
    assert.equal(rows[2].availability, 'AVAILABLE')
    assert(
      !Array.from(methods).some(
        (m) => m.startsWith('debug_') || m.startsWith('trace_'),
      ),
    )
    if (process.env.BB_TEST_INTERNAL_CALL_RESULT)
      await writeFile(
        process.env.BB_TEST_INTERNAL_CALL_RESULT,
        JSON.stringify(
          {
            test: 'T-CHAIN-011',
            source: 'ISOLATED_GETH_DEV_IPC_POSTGRESQL',
            checkedAt: new Date().toISOString(),
            image,
            chainId: spec.chainId,
            registry: registryAddress,
            eventId: verified.event.eventId,
            batchHash: direct.logs[0].topics[2],
            from,
            relay: created.contractAddress,
            readerMethods: Array.from(methods).sort(),
            publications: rows,
          },
          null,
          2,
        ) + '\n',
      )
  },
)
