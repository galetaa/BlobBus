import { createHash } from 'node:crypto'
import { lstat, statfs } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { ApplicationManifest } from '@blobbus/config'
import { readApplication, readBounded } from '@blobbus/config/files'
import { qualifiedSources, pinnedDeployment } from '@blobbus/chain/sources'
import { localMigrationPool } from '@blobbus/db/local-migration'
import { verifyStoreClient } from '@blobbus/db/migrations'
import { verifyConsumer } from '../../../apps/demo-consumer/src/database.ts'
import { chainEnvironment, validateProfile } from './configuration.ts'
import { storage, verifyRoleFile } from './storage.ts'
import type { Loaded } from './profile.ts'
import { Failure } from './profile.ts'
import { artifact, currentActor, decimal, hash, identifier, options, type OperationsContext } from './operations-common.ts'
import { eventSearchPage, occurrencePage } from '@blobbus/config/reader-view'

export interface LocalOperationsContext extends OperationsContext { loaded: Loaded; manifest: ApplicationManifest }
const hexQuantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/).transform(v => BigInt(v).toString())
const block = z.object({ number: hexQuantity, hash, parentHash: hash, timestamp: hexQuantity,
  baseFeePerGas: hexQuantity.optional(), blobGasUsed: hexQuantity.optional(), excessBlobGas: hexQuantity.optional() })
const hexBlock = (n: string) => '0x' + BigInt(n).toString(16)

export async function localOperator(context: LocalOperationsContext) {
  const user = await currentActor(context)
  if (!['owner', 'operator'].includes(user.role) || !user.scopes.includes('operations:read')) throw new Error('SCOPE_DENIED')
  const runtime = z.object({ appId: hash, chainId: decimal, registry: z.string(), manifestSha256: z.string() }).parse(await context.request('deployment-context'))
  if (runtime.appId !== context.appId || runtime.chainId !== String(context.manifest.domain.chainId) ||
      runtime.registry !== context.manifest.domain.verifyingContract || runtime.manifestSha256 !== context.manifest.digest)
    throw new Failure(6, 'DEPLOYMENT_CONTEXT_MISMATCH')
  return user
}
export async function operationSources(context: LocalOperationsContext) {
  await localOperator(context)
  const { config, directory } = context.loaded
  if (config.chain.mode === 'fixture') throw new Failure(5, 'LIVE_CHAIN_REQUIRED')
  const settings = chainEnvironment(config.chain, directory, 'ops-' + config.profile)
  const env = (key: string) => {
    const value = settings[key]
    if (value === undefined) throw new Error('MISSING_SOURCE_CONFIGURATION')
    return value
  }
  const source = qualifiedSources(context.manifest, env)
  await source.checkDeployment()
  return { source, deployment: pinnedDeployment(context.manifest, env), deploymentSha256: config.chain.sha256 }
}
async function chainEvidence(context: LocalOperationsContext) {
  const { source, deployment, deploymentSha256 } = await operationSources(context)
  const latest = block.parse(await source.rpc('eth_getBlockByNumber', ['latest', false]))
  const rawFinalized = await source.rpc('eth_getBlockByNumber', ['finalized', false])
  const finalized = rawFinalized === null ? null : block.parse(rawFinalized)
  if (finalized) {
    const canonical = block.parse(await source.rpc('eth_getBlockByNumber', [hexBlock(finalized.number), false]))
    if (canonical.hash !== finalized.hash || canonical.number !== finalized.number || BigInt(finalized.number) > BigInt(latest.number))
      throw new Failure(6, 'FINALITY_SOURCE_MISMATCH')
  }
  const stable = block.parse(await source.rpc('eth_getBlockByNumber', [hexBlock(latest.number), false]))
  if (stable.hash !== latest.hash) throw new Failure(4, 'HEAD_CHANGED')
  return { state: finalized ? 'VERIFIED' : 'FINALITY_UNAVAILABLE', observedAt: new Date().toISOString(),
    sourceId: source.sourceId, deploymentSha256, deployment, latest, finalized,
    transactionSubmissionProbed: false, blobRetrievalProbed: false }
}

async function protectedFile(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('INVALID_SECRET_FILE')
  return path
}
export async function storageObservation(context: LocalOperationsContext, component: 'publisher' | 'reader' | 'consumer') {
  await localOperator(context)
  const state = storage(context.loaded.config.profile)
  if (component === 'consumer') {
    const path = resolve(process.env.BB_CONSUMER_SQLITE ?? join(state.directory, 'apps', 'consumer.sqlite'))
    await protectedFile(path)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
      verifyConsumer(db)
      if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get())
        throw new Failure(6, 'SQLITE_INTEGRITY_FAILED')
      const subscriptions = db.prepare('SELECT id,manifest_digest FROM subscriptions ORDER BY id').all()
      if (subscriptions.some(row => row.manifest_digest !== context.manifest.digest)) throw new Error('MANIFEST_DIGEST_MISMATCH')
      const cursors = db.prepare('SELECT subscription_id,lane_key,last_sequence,lower(hex(last_event_id)) AS last_event_id,revision FROM local_cursors ORDER BY subscription_id,lane_key LIMIT 1001').all()
      const acknowledgements = db.prepare('SELECT state,CAST(count(*) AS TEXT) AS count FROM ack_outbox GROUP BY state ORDER BY state').all()
      const effects = db.prepare('SELECT state,CAST(count(*) AS TEXT) AS count FROM effect_outbox GROUP BY state ORDER BY state').all()
      return { state: 'VERIFIED', component, readOnly: true, appId: context.appId, schemaVersion: db.prepare('PRAGMA user_version').get()?.user_version,
        subscriptions: subscriptions.map(row => row.id), cursors: cursors.slice(0,1000), cursorsTruncated: cursors.length > 1000, acknowledgements, effects }
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close() }
  }
  const file = process.env[component === 'reader' ? 'BB_READER_DB_URL_FILE' : 'BB_PUBLISHER_DB_URL_FILE'] ?? await verifyRoleFile(state, component)
  await protectedFile(file)
  const pool = localMigrationPool(file, !['local-demo', 'ci'].includes(context.profile), process.env.BB_STORAGE_TLS_CA_FILE)
  try {
    const client = await pool.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query("SET LOCAL statement_timeout='5000ms'")
      const { rows: [identity] } = await client.query(`SELECT session_user AS login,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,
        pg_has_role(oid,'bb_migrator','MEMBER') AS owner_member,pg_has_role(oid,$1,'MEMBER') AS runtime_member
        FROM pg_roles WHERE rolname=session_user`, ['bb_' + component])
      if (!identity || identity.rolsuper || identity.rolcreaterole || identity.rolcreatedb || identity.rolbypassrls || identity.owner_member || !identity.runtime_member)
        throw new Failure(3, 'RUNTIME_CREDENTIAL_REQUIRED')
      await verifyStoreClient(client, component)
      const { rows: [database] } = await client.query(`SELECT current_setting('server_version') AS version,
        current_setting('fsync') AS fsync,current_setting('synchronous_commit') AS synchronous_commit,
        current_setting('full_page_writes') AS full_page_writes,pg_is_in_recovery() AS replica,
        pg_database_size(current_database())::text AS bytes`)
      if (database.fsync !== 'on' || database.synchronous_commit === 'off' || database.full_page_writes !== 'on')
        throw new Failure(6, 'POSTGRES_DURABILITY_DISABLED')
      const { rows: ledger } = await client.query('SELECT version,name,digest FROM ' + component + '.schema_migrations ORDER BY version')
      const { rows: indexes } = await client.query(`SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND (NOT i.indisvalid OR NOT i.indisready) ORDER BY c.relname`, [component])
      if (indexes.length) throw new Failure(6, 'POSTGRES_INDEX_INVALID')
      const { rows: contexts } = await client.query('SELECT id FROM ' + component + '.contexts WHERE app_id=decode($1,\'hex\') ORDER BY id', [context.appId.slice(2)])
      return { state: 'VERIFIED', component, readOnly: true, appId: context.appId, database, contexts: contexts.map(row => row.id),
        migrationVersion: ledger.at(-1)?.version, migrationLedgerSha256: createHash('sha256').update(JSON.stringify(ledger)).digest('hex') }
    } finally { await client.query('ROLLBACK').catch(() => {}); client.release() }
  } finally { await pool.end() }
}

export async function localOperationCommand(resource: string | undefined, action: string | undefined, flags: string[], context: LocalOperationsContext): Promise<unknown | undefined> {
  if (resource === 'chain' && action === 'capabilities') {
    const opts = options(flags, [], ['verify'])
    if (!opts.verify) throw new Error('INVALID_ARGUMENTS')
    const evidence = await chainEvidence(context)
    if (!evidence.finalized) process.exitCode = 5
    return evidence
  }
  if (resource === 'rpc' && action === 'diagnose') {
    const opts = options(flags, ['endpoint']), endpoint = z.enum(['execution', 'beacon']).parse(opts.endpoint)
    const { source } = await operationSources(context)
    const started = performance.now()
    const result = endpoint === 'execution'
      ? { head: block.parse(await source.rpc('eth_getBlockByNumber', ['latest', false])), syncing: await source.rpc('eth_syncing', []) }
      : z.object({ data: z.object({ head_slot: decimal, sync_distance: decimal, is_syncing: z.boolean(), is_optimistic: z.boolean().optional(), el_offline: z.boolean().optional() }) }).parse(await source.beacon('/eth/v1/node/syncing'))
    return { state: 'OBSERVED', endpoint, sourceId: source.sourceId, elapsedMs: Math.round(performance.now() - started), result }
  }
  if (resource === 'chain' && action === 'finality-evidence') {
    const opts = options(flags, ['incident', 'output'], ['export'])
    const incidentId = identifier.parse(opts.incident)
    if (!opts.export) throw new Error('INVALID_ARGUMENTS')
    const evidence = await chainEvidence(context)
    if (!evidence.finalized) process.exitCode = 5
    return artifact({ format: 'blobbus-finality-evidence-v1', appId: context.appId, incidentId, ...evidence }, opts.output)
  }
  if (resource === 'chain' && action === 'reorg-inspect') {
    const opts = options(flags, ['from-block', 'to-block'])
    const from = BigInt(decimal.parse(opts['from-block'])), { source } = await operationSources(context)
    const head = block.parse(await source.rpc('eth_getBlockByNumber', ['latest', false]))
    const to = opts['to-block'] === undefined ? BigInt(head.number) : BigInt(decimal.parse(opts['to-block']))
    if (to < from || to > BigInt(head.number) || to - from >= 256n) throw new Error('INVALID_BLOCK_RANGE')
    const blocks: z.infer<typeof block>[] = []
    for (let start = from; start <= to; start += 8n) {
      const numbers = Array.from({ length: Number(to - start >= 7n ? 8n : to - start + 1n) }, (_, i) => start + BigInt(i))
      const page = await Promise.all(numbers.map(async n => {
        const observed = block.parse(await source.rpc('eth_getBlockByNumber', [hexBlock(String(n)), false]))
        if (observed.number !== String(n)) throw new Error('RPC_CONTRADICTION')
        return observed
      }))
      blocks.push(...page)
    }
    for (let i = 1; i < blocks.length; i++) if (blocks[i]!.parentHash !== blocks[i-1]!.hash) throw new Error('RPC_CONTRADICTION')
    const observedEvents = eventSearchPage.parse(await context.request('events?' + new URLSearchParams({ blockFrom: String(from), blockTo: String(to), limit: '50' })))
    const observations: { eventId: string; chainState: string; blockNumber: string; observedHash: string; canonicalHash: string; matches: boolean }[] = []
    let complete = !observedEvents.hasMore
    for (const event of observedEvents.items) {
      if (event.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
      const page = occurrencePage.parse(await context.request('events/' + event.eventId + '/occurrences?' + new URLSearchParams({ blockFrom: String(from), blockTo: String(to), limit: '50' })))
      complete &&= !page.hasMore
      for (const occurrence of page.items) {
        const canonical = blocks.find(row => row.number === occurrence.blockNumber)
        if (!canonical) throw new Error('OPERATION_SCOPE_MISMATCH')
        const matches = canonical.hash === occurrence.blockHash
        observations.push({ eventId: event.eventId, chainState: occurrence.chainState, blockNumber: occurrence.blockNumber, observedHash: occurrence.blockHash, canonicalHash: canonical.hash, matches })
        if (!matches && occurrence.chainState === 'FINALIZED') throw new Failure(6, 'FINALIZED_HISTORY_CONFLICT')
      }
    }
    const stable = block.parse(await source.rpc('eth_getBlockByNumber', [hexBlock(head.number), false]))
    if (stable.hash !== head.hash) throw new Error('HEAD_CHANGED')
    if (!complete) process.exitCode = 5
    return { state: complete ? 'OBSERVED' : 'INCOMPLETE', appId: context.appId, sourceId: source.sourceId, fromBlock: String(from), toBlock: String(to), anchor: head,
      blocks, readerObservations: observations, readerObservationsComplete: complete, nextCursor: observedEvents.nextCursor }
  }
  if (resource === 'storage' && (action === 'diagnose' || action === 'verify')) {
    const opts = options(flags, ['component'], ['read-only']), component = z.enum(['publisher', 'reader', 'consumer']).parse(opts.component)
    if (action === 'verify' && !opts['read-only']) throw new Error('READ_ONLY_REQUIRED')
    return storageObservation(context, component)
  }
  if (resource === 'recovery' && action === 'preflight') {
    options(flags, [])
    await localOperator(context)
    const checks: { component: string; state: string; code?: string; result?: unknown }[] = []
    for (const component of ['publisher', 'reader', 'consumer'] as const) {
      try { checks.push({ component, state: 'VERIFIED', result: await storageObservation(context, component) }) }
      catch (error) { checks.push({ component, state: 'UNAVAILABLE', code: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'STORAGE_UNAVAILABLE' }) }
    }
    try {
      const validated = await validateProfile(context.loaded)
      checks.push({ component: 'configuration', state: 'VERIFIED', result: validated.data })
    } catch { checks.push({ component: 'configuration', state: 'UNAVAILABLE', code: 'PROFILE_VERIFICATION_FAILED' }) }
    try {
      const fs = await statfs(storage(context.loaded.config.profile).directory, { bigint: true })
      checks.push({ component: 'disk', state: 'OBSERVED', result: { availableBytes: String(fs.bavail * fs.bsize) } })
    } catch { checks.push({ component: 'disk', state: 'UNAVAILABLE', code: 'STORAGE_DIRECTORY_UNAVAILABLE' }) }
    const passed = checks.every(row => row.state !== 'UNAVAILABLE')
    if (!passed) process.exitCode = 5
    return { state: passed ? 'PASSED' : 'BLOCKED', appId: context.appId, readOnly: true, checks, liveActivationAllowed: false }
  }
  return undefined
}

export function applicationFromProfile(loaded: Loaded) {
  const { application } = loaded.config
  return readApplication(resolve(loaded.directory, application.manifest), application.sha256, resolve(loaded.directory, application.schemas))
}
export function fileSha256(path: string, limit = 1048576) {
  return createHash('sha256').update(readBounded(path, limit)).digest('hex')
}
