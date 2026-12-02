import type { Pool } from 'pg'
import type { ApplicationManifest } from '@blobbus/config'
import type { CallRpc } from '@blobbus/chain'
import { z } from 'zod'
import { HeaderScanner } from '../../../apps/reader/dist/scanner.js'
import { verifyNext } from '../../../apps/reader/dist/verifier-store.js'
import { projectNext } from '../../../apps/reader/dist/projections.js'
import { evaluateCheckpoints } from '../../../apps/reader/dist/checkpoints.js'
import type { BlobSource } from '../../../apps/reader/dist/retrieve.js'
import { writeReaderIndex, type IndexScope } from './reader-index.ts'
import { dbBytes } from '@blobbus/db/transaction'

const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/).transform(value => BigInt(value))
const block = z.object({ number: quantity, hash: z.string().regex(/^0x[0-9a-f]{64}$/) })
interface Source { rpc: CallRpc; beacon(path: string): Promise<unknown>; sourceId: string }

/** Runs only against a newly provisioned Reader database with a bb_reader login. */
export async function rebuildReaderIndex(db: Pool, contextId: string, manifest: ApplicationManifest, source: Source,
  scope: IndexScope, archives: readonly BlobSource[], indexPath: string, requestedCheckpoints: readonly { laneId: string; checkpointId: string }[] = [], deadlineMs = 14400000) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1000 || deadlineMs > 14400000) throw new Error('INVALID_REBUILD_DEADLINE')
  const started = Date.now(), through = BigInt(scope.throughBlock), first = BigInt(scope.firstBlock)
  const readerIdentity = (await db.query(`SELECT session_user,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,
    pg_has_role(oid,'bb_migrator','MEMBER') AS owner_member,pg_has_role(oid,'bb_reader','MEMBER') AS reader_member
    FROM pg_roles WHERE rolname=session_user`)).rows[0]
  const namespaces = (await db.query("SELECT count(*)::text AS count FROM pg_namespace WHERE nspname IN ('publisher','control')")).rows[0].count
  if (!readerIdentity || readerIdentity.rolsuper || readerIdentity.rolcreaterole || readerIdentity.rolcreatedb || readerIdentity.rolbypassrls ||
      readerIdentity.owner_member || !readerIdentity.reader_member || namespaces !== '0') throw new Error('INDEPENDENT_READER_DATABASE_REQUIRED')
  const initial = (await db.query('SELECT last_number FROM reader.scan_cursors WHERE context_id=$1', [contextId])).rows[0]
  if (!initial || initial.last_number !== null) throw new Error('EMPTY_READER_REQUIRED')
  const scanner = new HeaderScanner(db, contextId, manifest, source.rpc, source.sourceId)
  async function anchor() {
    const at = block.parse(await source.rpc('eth_getBlockByNumber', ['0x' + through.toString(16), false]))
    const final = block.parse(await source.rpc('eth_getBlockByNumber', ['finalized', false]))
    if (at.number !== through || at.hash !== scope.finalizedHash || final.number < through) throw new Error('FINALIZED_HISTORY_CONFLICT')
  }
  await anchor()
  let position = first-1n, scanWindows = 0, retrievals = 0, projections = 0
  const time = () => { if (Date.now()-started > deadlineMs) throw new Error('READER_REBUILD_DEADLINE') }
  async function drain() {
    for (;;) {
      time()
      const result = await verifyNext(db, contextId, manifest, source.rpc, source.beacon, source.sourceId, archives)
      if (result.state === 'IDLE') break
      retrievals++
    }
    for (;;) { time(); if (!(await projectNext(db, contextId))) break; projections++ }
    await evaluateCheckpoints(db, contextId)
  }
  while (position < through) {
    time()
    const before = position, window = through-position < 32n ? Number(through-position) : 32
    const result = await scanner.scan(window)
    if (result.state === 'HALT' || result.state === 'REWOUND') throw new Error('FINALIZED_HISTORY_CONFLICT')
    const row = (await db.query('SELECT last_number,halted_reason FROM reader.scan_cursors WHERE context_id=$1', [contextId])).rows[0]
    if (row.halted_reason !== null || row.last_number === null) throw new Error('READER_REBUILD_HALTED')
    position = BigInt(row.last_number)
    if (position <= before || position > through) throw new Error('READER_REBUILD_NO_PROGRESS')
    scanWindows++
    await drain()
  }
  await drain(); await anchor()
  const summary = (await db.query(`SELECT
    (SELECT count(*)::text FROM reader.publications WHERE context_id=$1) AS publications,
    (SELECT count(*)::text FROM reader.event_contents WHERE context_id=$1) AS events,
    (SELECT count(*)::text FROM reader.event_occurrences WHERE context_id=$1) AS occurrences,
    (SELECT count(*)::text FROM reader.checkpoint_contents WHERE context_id=$1) AS checkpoints,
    (SELECT count(*)::text FROM reader.publications p JOIN reader.publication_contents c ON c.publication_id=p.id WHERE p.context_id=$1 AND c.availability<>'AVAILABLE') AS unavailable,
    (SELECT count(*)::text FROM reader.publications p JOIN reader.retrieval_jobs j ON j.publication_id=p.id WHERE p.context_id=$1 AND j.state<>'DONE') AS unresolved_retrievals,
    (SELECT count(*)::text FROM reader.lanes l LEFT JOIN reader.lane_projections p ON p.lane_pk=l.id WHERE l.context_id=$1 AND (p.first_gap IS NOT NULL OR p.conflict_at IS NOT NULL)) AS blocked_lanes,
    (SELECT count(*)::text FROM reader.event_validation WHERE context_id=$1 AND verification<>'VALID') AS invalid_events`, [contextId])).rows[0]
  const requested = await db.query(`SELECT '0x'||encode(cp.checkpoint_id,'hex') AS id,'0x'||encode(l.lane_id,'hex') AS "laneId",cp.evidence_state,cp.verified_through::text,cp.last_sequence::text
    FROM reader.checkpoint_status cp JOIN reader.lanes l ON l.id=cp.lane_pk WHERE cp.context_id=$1 AND cp.checkpoint_id=ANY($2::bytea[]) ORDER BY cp.checkpoint_id`, [contextId, requestedCheckpoints.map(row => dbBytes(row.checkpointId))])
  const requestedLanes = new Map(requestedCheckpoints.map(row => [row.checkpointId, row.laneId]))
  const checkpointComplete = requestedCheckpoints.length > 0 && requested.rows.length === requestedCheckpoints.length && requested.rows.every(row => requestedLanes.get(row.id) === row.laneId && row.evidence_state === 'SATISFIED' && row.verified_through === row.last_sequence)
  const complete = summary.unavailable === '0' && summary.unresolved_retrievals === '0' && summary.blocked_lanes === '0' && summary.invalid_events === '0' && (requestedCheckpoints.length === 0 || checkpointComplete)
  const index = await writeReaderIndex(db, contextId, manifest, scope, indexPath)
  return { state: complete ? 'VERIFIED' as const : 'INCOMPLETE' as const, scope, contextId, counts: summary, requestedCheckpoints: requested.rows,
    verificationScope: requestedCheckpoints.length > 0 ? 'REQUESTED_SIGNED_PREFIXES' : 'CANONICAL_RANGE_ONLY',
    checkpointComplete, signedPrefixCompleteness: checkpointComplete ? 'VERIFIED_REQUESTED_PREFIXES' : 'NOT_VERIFIED',
    index, runtimeRole: 'bb_reader' as const, publisherDatabaseAccess: false as const, sourceId: source.sourceId,
    scanWindows, retrievals, projections, elapsedMs: Date.now()-started, liveActivationAllowed: false as const }
}
