import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { manifest, events } from '../../../apps/demo-consumer/test/support.mjs'
import { recoveryPrefixFixture, fixtureHash, fixtureRuntimeBytecodeHash } from '../../../apps/reader/test/recovery-support.mjs'
import { testDatabaseUrl } from '../../db/test/connection.mjs'
import { rebuildOperationCommand } from '../src/operations-rebuild.ts'
import { readReaderIndex, writeReaderIndex } from '../src/reader-index.ts'
import { readRebuildReceipt } from '../src/reader-rebuild.ts'

// REQ-OPS-041 / RB-11, REQ-OPS-035 / RB-05. Real separate PostgreSQL clusters,
// SCRAM, Reader runtime pipeline and authenticated plan binding. Ethereum RPC
// observations deliberately come from the deterministic HTTP fixture below.
test('independent Reader rebuild uses only chain evidence, verifies requested prefix, compares index and seals its stopped namespace', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-reader-independent-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), reader = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), reader.end()]))
  await migrateStore(owner, 'reader')
  const fixture = await recoveryPrefixFixture(owner, reader, manifest, [events[0], events[6], events[12]])
  let loseTransaction = false, conflictingFinality = false
  const server = createServer(async (request, response) => {
    try {
      response.setHeader('content-type', 'application/json')
      if (request.method === 'GET') {
        assert(['/eth/v2/beacon/blocks/head', '/eth/v2/beacon/blocks/finalized'].includes(request.url))
        response.end(JSON.stringify(await fixture.source.beacon('/eth/v2/beacon/blocks/finalized'))); return
      }
      const chunks = []; for await (const chunk of request) chunks.push(chunk)
      const query = JSON.parse(Buffer.concat(chunks)), { method, params } = query
      const result = method === 'eth_getCode' ? '0x6000'
        : method === 'eth_getBlockByHash' ? await fixture.rpc('eth_getBlockByNumber', ['0x' + BigInt(params[0]).toString(16), false])
        : method === 'eth_getTransactionByHash' && loseTransaction && params[0] === fixtureHash(1001) ? null
        : await fixture.rpc(method, params)
      if (conflictingFinality && method === 'eth_getBlockByNumber' && params[0] === '0x2') result.hash = fixtureHash(999)
      response.end(JSON.stringify({ jsonrpc: '2.0', id: query.id, result }))
    } catch (error) { response.statusCode = 500; response.end(JSON.stringify({ error: String(error) })) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port
  await writeFile(join(directory, 'execution.url'), url, { mode: 0o600 }); await writeFile(join(directory, 'beacon.url'), url, { mode: 0o600 })
  const deployment = { chainId: String(manifest.domain.chainId), genesisHash: fixtureHash(0), registryAddress: manifest.domain.verifyingContract,
    firstScanBlock: '1', deploymentBlockNumber: '1', deploymentBlockHash: fixtureHash(1), runtimeBytecodeHash: fixtureRuntimeBytecodeHash, activeFork: 'electra', wrapper: 'EIP-4844 v0' }
  const deploymentBytes = JSON.stringify(deployment), deploymentSha = createHash('sha256').update(deploymentBytes).digest('hex')
  await writeFile(join(directory, 'deployment.json'), deploymentBytes, { mode: 0o600 })
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const config = { profile: 'local-demo', application: { manifest: join(root, 'fixtures/gpu-acceptance/application.json'), sha256: manifest.digest,
    schemas: join(root, 'packages/config/schemas') }, chain: { mode: 'local-electra', deployment: 'deployment.json', sha256: deploymentSha,
    executionUrlFile: 'execution.url', beaconUrlFile: 'beacon.url' } }
  const actor = { userId: randomUUID(), csrfToken: randomBytes(32).toString('base64url'), role: 'owner', appIds: [manifest.appId], scopes: ['operations:read'] }
  const context = { appId: manifest.appId, origin: 'http://127.0.0.1:3000', profile: 'local-demo', loaded: { config, directory }, manifest,
    current: async () => actor, request: async path => {
      assert.equal(path, 'deployment-context')
      return { appId: manifest.appId, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, manifestSha256: manifest.digest }
    }, command() {}, operation() {} }
  const set = join(directory, 'checkpoint-set.json')
  await writeFile(set, JSON.stringify({ format: 'blobbus-recovery-checkpoint-set-v1', applicationSha256: manifest.digest,
    checkpoints: [{ checkpointId: fixture.checkpointId, laneId: fixture.laneId }], subscriptions: [] }), { mode: 0o600 })
  const names = ['BB_OPS_STATE_DIR', 'BB_READER_DB_URL_FILE'], old = new Map(names.map(name => [name, process.env[name]]))
  t.after(() => { for (const [name,value] of old) { if (value === undefined) delete process.env[name]; else process.env[name] = value }; process.exitCode = 0 })
  process.env.BB_OPS_STATE_DIR = join(directory, 'operator')
  process.env.BB_READER_DB_URL_FILE = join(directory, 'reader.url')
  await writeFile(process.env.BB_READER_DB_URL_FILE, testDatabaseUrl('bb_test_reader'), { mode: 0o600 })
  const target = join(directory, 'rebuilt')
  const plan = await rebuildOperationCommand('reader', 'rebuild-plan', ['--target', target, '--to-finalized', fixtureHash(2), '--checkpoint-set', set, '--dry-run'], context)
  assert.equal(plan.scope.firstBlock, '1'); assert.equal(plan.scope.throughBlock, '2'); assert.equal(plan.publisherDatabaseAccess, false)
  const apply = ['--plan', plan.planId, '--expected-revision', plan.planId, '--apply', '--reason', 'Independent recovery drill']
  await assert.rejects(rebuildOperationCommand('reader', 'rebuild', [...apply.slice(0,3), '0'.repeat(64), ...apply.slice(4)], context), /REVISION_CONFLICT/)
  const result = await rebuildOperationCommand('reader', 'rebuild', apply, context)
  assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result.result)); assert.equal(result.resultState, 'VERIFIED')
  assert.equal(result.verificationScope, 'REQUESTED_SIGNED_PREFIXES'); assert.equal(result.signedPrefixCompleteness, 'VERIFIED_REQUESTED_PREFIXES')
  assert.equal(result.result.runtimeRole, 'bb_reader'); assert.equal(result.result.publisherDatabaseAccess, false)
  assert.equal(result.result.checkpointComplete, true); assert.equal(result.result.requestedCheckpoints[0].id, fixture.checkpointId)
  assert.equal(result.result.counts.events, '3'); assert.equal(result.result.counts.occurrences, '3')
  assert.equal(result.state, 'STOPPED'); assert.equal(result.networkAccess, 'DENY_ALL')
  for (const absent of ['postgres/data/postmaster.pid', 'postgres/input.json', 'postgres/admin.password', 'postgres/admin.pgpass', 'credentials'])
    await assert.rejects(readFile(join(target, absent)), error => error.code === 'ENOENT')
  assert.match(await readFile(join(target, 'postgres/data/pg_hba.conf'), 'utf8'), /^local all all reject/m)
  const copy = await readReaderIndex(join(target, 'postgres/reader-index.jsonl'))
  assert.equal(copy.counts.EVENT, '3'); assert.equal(copy.counts.CHECKPOINT, '1')
  // A failed output reservation must not acquire/leak the sole pooled client.
  const bounded = new pg.Pool({ user: 'bb_test_reader', max: 1, connectionTimeoutMillis: 1000 })
  await assert.rejects(writeReaderIndex(bounded, fixture.contextId, manifest, copy.scope, join(target, 'postgres/reader-index.jsonl')), { code: 'EEXIST' })
  assert.equal(bounded.totalCount, bounded.idleCount)
  assert.equal((await bounded.query('SELECT 1 AS n')).rows[0].n, 1)
  await bounded.end()
  const same = await rebuildOperationCommand('reader', 'compare', ['--left', 'current', '--right', target], context)
  assert.equal(same.state, 'MATCH', JSON.stringify(same))
  await owner.query("UPDATE reader.publication_contents pc SET availability='CORRUPT' FROM reader.publications p WHERE pc.publication_id=p.id AND p.context_id=$1 AND p.transport='CALLDATA'", [fixture.contextId])
  const differences = join(directory, 'all-differences.jsonl')
  const changed = await rebuildOperationCommand('reader', 'compare', ['--left', 'current', '--right', target, '--output', differences], context)
  assert.equal(changed.state, 'DIFFERENT'); assert.equal(changed.differences.total, '1'); assert.equal(changed.differences.changed, '1')
  assert.equal(changed.differences.sample[0].left.availability, 'CORRUPT'); assert.equal(changed.differences.sample[0].right.availability, 'AVAILABLE')
  assert.equal(changed.differences.complete, true)
  const differenceRows = (await readFile(differences, 'utf8')).trimEnd().split('\n').map(JSON.parse)
  assert.equal(differenceRows.length, 3); assert.equal(differenceRows[1].type, 'CHANGED'); process.exitCode = 0
  await owner.query("UPDATE reader.publication_contents pc SET availability='AVAILABLE' FROM reader.publications p WHERE pc.publication_id=p.id AND p.context_id=$1 AND p.transport='CALLDATA'", [fixture.contextId])
  const rawIndex = (await readFile(join(target, 'postgres/reader-index.jsonl'), 'utf8')).trimEnd().split('\n')
  const forgedFooter = JSON.parse(rawIndex.at(-1)); forgedFooter.counts.EVENT = '4'
  const forged = join(directory, 'forged-index.jsonl')
  await writeFile(forged, rawIndex.slice(0,-1).join('\n') + '\n' + JSON.stringify(forgedFooter) + '\n', { mode: 0o600 })
  await assert.rejects(readReaderIndex(forged), /READER_INDEX_INTEGRITY_FAILED/)
  assert.equal((await rebuildOperationCommand('reader', 'rebuild', apply, context)).replayed, true)
  assert.equal((await rebuildOperationCommand('operation', 'get', ['--kind', 'reader-rebuild', '--target', target, '--id', result.operationId], context)).status, 'SUCCEEDED')
  assert.equal((await owner.query('SELECT count(*)::text AS n FROM reader.contexts')).rows[0].n, '1')
  assert.equal((await owner.query('SELECT count(*)::text AS n FROM reader.event_contents')).rows[0].n, '3')
  const receiptFile = join(target, 'operator-receipt.json'), receipt = await readFile(receiptFile)
  await unlink(receiptFile)
  await assert.rejects(rebuildOperationCommand('reader', 'rebuild', apply, context), /UNKNOWN_REQUIRES_INSPECTION/)
  await writeFile(receiptFile, receipt, { mode: 0o600 })
  assert.equal((await readRebuildReceipt(context, target)).status, 'SUCCEEDED')
  actor.role = 'viewer'
  await assert.rejects(rebuildOperationCommand('reader', 'rebuild', apply, context), /SCOPE_DENIED/)
  actor.role = 'owner'
  const available = await rebuildOperationCommand('archive', 'verify-range', ['--from-block', '1', '--to-block', '2', '--checkpoint-set', set], context)
  assert.equal(available.state, 'VERIFIED'); assert.equal(available.retainedReader, false)
  const rangeOnly = await rebuildOperationCommand('archive', 'verify-range', ['--from-block', '1', '--to-block', '2'], context)
  assert.equal(rangeOnly.state, 'VERIFIED'); assert.equal(rangeOnly.result.verificationScope, 'CANONICAL_RANGE_ONLY')
  assert.equal(rangeOnly.result.signedPrefixCompleteness, 'NOT_VERIFIED'); assert.equal(rangeOnly.result.checkpointComplete, false)
  loseTransaction = true
  const incomplete = await rebuildOperationCommand('archive', 'verify-range', ['--from-block', '1', '--to-block', '2', '--checkpoint-set', set], context)
  assert.equal(incomplete.state, 'INCOMPLETE', JSON.stringify(incomplete)); assert.equal(incomplete.result.checkpointComplete, false)
  assert.equal(incomplete.result.counts.unavailable, '1'); process.exitCode = 0
  conflictingFinality = true
  await assert.rejects(rebuildOperationCommand('reader', 'rebuild-plan', ['--target', join(directory, 'conflicting'), '--to-finalized', fixtureHash(2), '--dry-run'], context), /DEPLOYMENT_MISMATCH|FINALITY_SOURCE_MISMATCH/)
  await writeFile(join(target, 'configuration/deployment.json'), '{}')
  await assert.rejects(readRebuildReceipt(context, target), /RESTORE_TARGET_CHANGED/)
})
