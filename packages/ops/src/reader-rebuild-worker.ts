import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'
import pg from 'pg'
import { z } from 'zod'
import { readApplication } from '@blobbus/config/files'
import { qualifiedSources } from '@blobbus/chain'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { provisionReader } from '../../../apps/reader/dist/scanner.js'
import { privateDocument } from './operations-plans.ts'
import { readerRebuildInput } from './reader-rebuild-input.ts'
import { rebuildReaderIndex } from './reader-rebuild-core.ts'
import { localRecoveryArchive } from './reader-local-archive.ts'
import { targetInventory } from './operations-target.ts'

process.umask(0o077)
const stage = resolve(process.env.HOME ?? ''), inputFile = process.env.BB_READER_REBUILD_INPUT
if (!inputFile || resolve(inputFile) !== join(stage, 'input.json') || process.env.PGDATABASE !== 'bb_rebuild' || process.env.PGUSER !== 'bb_rebuild_admin') throw new Error('INVALID_REBUILD_ENVIRONMENT')
const admin = new pg.Pool({ max: 1 }), password = randomBytes(32).toString('hex')
let runtime: pg.Pool | undefined
try {
  const input = readerRebuildInput.parse(await privateDocument(inputFile))
  const manifest = readApplication(input.manifestFile, input.scope.applicationSha256, input.schemas)
  const settings: Record<string,string> = { BB_DEPLOYMENT_MANIFEST_FILE: input.deploymentFile, BB_DEPLOYMENT_MANIFEST_SHA256: input.deploymentSha256,
    BB_EL_URL_FILE: input.executionUrlFile, BB_CL_URL_FILE: input.beaconUrlFile, BB_RPC_SOURCE_ID: input.sourceId }
  const source = qualifiedSources(manifest, name => { const value = settings[name]; if (!value) throw new Error('MISSING_REBUILD_SETTING'); return value })
  await source.checkDeployment()
  async function finalizedAnchor() {
    const final = z.object({ version: z.literal('electra'), execution_optimistic: z.literal(false), finalized: z.literal(true), data: z.object({ message: z.object({ body: z.object({
      execution_payload: z.object({ block_number: z.string().regex(/^(0|[1-9][0-9]*)$/), block_hash: z.string().regex(/^0x[0-9a-f]{64}$/) }) }) }) }) })
      .parse(await source.beacon('/eth/v2/beacon/blocks/finalized')).data.message.body.execution_payload
    const canonical = z.object({ hash: z.string() }).parse(await source.rpc('eth_getBlockByNumber', ['0x' + BigInt(final.block_number).toString(16), false]))
    if (canonical.hash !== final.block_hash || BigInt(final.block_number) < BigInt(input.scope.throughBlock) || source.genesisHash !== input.scope.genesisHash ||
        BigInt(input.scope.firstBlock) < BigInt(source.firstScanBlock)) throw new Error('FINALITY_SOURCE_MISMATCH')
    return { number: final.block_number, hash: final.block_hash }
  }
  const finalizedBefore = await finalizedAnchor()
  if (input.archiveDirectory && (await targetInventory(input.archiveDirectory)).sha256 !== input.archiveInventorySha256) throw new Error('ARCHIVE_PLAN_CHANGED')
  await migrateStore(admin, 'reader')
  const contextId = await provisionReader(admin, manifest, input.scope.firstBlock)
  const ddl = await admin.query("SELECT format('CREATE ROLE bb_rebuild_runtime LOGIN IN ROLE bb_reader PASSWORD %L',$1::text) AS sql", [password])
  await admin.query(ddl.rows[0].sql)
  runtime = new pg.Pool({ user: 'bb_rebuild_runtime', password, max: 2, connectionTimeoutMillis: 5000 })
  await verifyStore(runtime, 'reader')
  const archives = input.archiveDirectory ? [localRecoveryArchive(input.archiveDirectory, { genesisHash: source.genesisHash, registry: manifest.domain.verifyingContract, appId: manifest.appId }), { name: 'network' as const }] : [{ name: 'network' as const }]
  const result = await rebuildReaderIndex(runtime, contextId, manifest, source, input.scope, archives, join(stage, 'reader-index.jsonl'), input.requestedCheckpoints, input.deadlineMs)
  const finalizedAfter = await finalizedAnchor()
  if (BigInt(finalizedAfter.number) < BigInt(finalizedBefore.number) ||
      z.object({ hash: z.string() }).parse(await source.rpc('eth_getBlockByNumber', ['0x' + BigInt(finalizedBefore.number).toString(16), false])).hash !== finalizedBefore.hash)
    throw new Error('FINALIZED_HISTORY_CONFLICT')
  if (input.archiveDirectory && (await targetInventory(input.archiveDirectory)).sha256 !== input.archiveInventorySha256) throw new Error('ARCHIVE_PLAN_CHANGED')
  await writeFile(join(stage, 'result.json'), JSON.stringify({ ...result, finalizedBefore, finalizedAfter }) + '\n', { flag: 'wx', mode: 0o600 })
} catch (error) {
  const code = error instanceof Error && /^[A-Z][A-Z_]{1,79}$/.test(error.message) ? error.message : 'READER_REBUILD_FAILED'
  await writeFile(join(stage, 'result.json'), JSON.stringify({ state: 'FAILED', code, publisherDatabaseAccess: false, liveActivationAllowed: false }) + '\n', { flag: 'wx', mode: 0o600 })
} finally {
  await runtime?.end()
  await admin.query('DROP ROLE IF EXISTS bb_rebuild_runtime')
  await admin.end()
}
