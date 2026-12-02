import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { ApplicationManifest } from '@blobbus/config'
import { parseExactJson } from '@blobbus/config'
import { dbBytes, dbHex } from '@blobbus/db/transaction'
import { canonical } from './operations-plans.ts'
import { sha256 } from './operations-target.ts'
import { hash, decimal } from './operations-common.ts'

export const indexScope = z.strictObject({ appId: hash, applicationSha256: sha256, chainId: decimal,
  registry: z.string().regex(/^0x[0-9a-f]{40}$/), genesisHash: hash, firstBlock: decimal, throughBlock: decimal, finalizedHash: hash })
export type IndexScope = z.infer<typeof indexScope>
const header = z.strictObject({ type: z.literal('HEADER'), format: z.literal('blobbus-reader-index-v1'), scope: indexScope,
  assurance: z.literal('CANONICAL_IDENTITIES_AND_OCCURRENCES') })
export function readerIndexKey(value: unknown) {
  const row = z.record(z.string(), z.unknown()).parse(value), type = z.enum(['PUBLICATION', 'EVENT', 'OCCURRENCE', 'CHECKPOINT']).parse(row.type)
  const number = (name: string) => decimal.parse(row[name]).padStart(78, '0')
  const digest = (name: string) => hash.parse(row[name])
  if (type === 'PUBLICATION') return '0/' + [number('block'), number('transactionIndex'), number('logIndex'), digest('transactionHash')].join('/')
  if (type === 'EVENT') return '1/' + digest('eventId')
  if (type === 'OCCURRENCE') return '2/' + [digest('eventId'), number('block'), number('logIndex'), String(z.number().int().min(0).max(255).parse(row.recordIndex)).padStart(3,'0'), digest('transactionHash')].join('/')
  return '3/' + [digest('checkpointId'), number('block'), number('logIndex'), digest('transactionHash')].join('/')
}

/** Normalized public evidence excludes database-local UUIDs and timestamps. */
export async function writeReaderIndex(db: Pool, ctx: string, manifest: ApplicationManifest, scope: IndexScope, path: string) {
  // Reserve the output before borrowing a bounded database connection. EEXIST,
  // ENOSPC or EACCES must not strand a client and block pool shutdown.
  const file = await open(path, 'wx', 0o600), digest = createHash('sha256')
  let client: PoolClient | undefined
  let count = 0
  const counts: Record<string, string> = {}
  async function emit(value: unknown) { const line = canonical(value) + '\n'; await file.writeFile(line); digest.update(line); count++ }
  try {
    client = await db.connect()
    indexScope.parse(scope)
    if (scope.appId !== manifest.appId || scope.applicationSha256 !== manifest.digest || scope.chainId !== String(manifest.domain.chainId) ||
        scope.registry !== manifest.domain.verifyingContract || BigInt(scope.firstBlock) > BigInt(scope.throughBlock)) throw new Error('INDEX_SCOPE_MISMATCH')
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const { rows: [state] } = await client.query(`SELECT s.*,x.app_id,x.chain_id,x.registry FROM reader.scan_cursors s
      JOIN reader.contexts x ON x.id=s.context_id WHERE x.id=$1`, [ctx])
    if (!state || state.halted_reason !== null || state.manifest_digest.toString('hex') !== manifest.digest ||
        dbHex(state.app_id) !== manifest.appId || state.chain_id !== scope.chainId || dbHex(state.registry) !== scope.registry ||
        state.finalized_number === null || BigInt(state.finalized_number) < BigInt(scope.throughBlock)) throw new Error('INDEX_SCOPE_UNAVAILABLE')
    const coverage = await client.query(`SELECT count(*)::text AS count FROM reader.chain_blocks WHERE chain_id=$1 AND canonical AND finalized
      AND number BETWEEN $2 AND $3`, [scope.chainId, scope.firstBlock, scope.throughBlock])
    if (BigInt(coverage.rows[0].count) !== BigInt(scope.throughBlock)-BigInt(scope.firstBlock)+1n) throw new Error('INDEX_COVERAGE_INCOMPLETE')
    if (!(await client.query('SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND block_hash=$3 AND canonical AND finalized',
      [scope.chainId, scope.throughBlock, dbBytes(scope.finalizedHash)])).rowCount) throw new Error('FINALIZED_HISTORY_CONFLICT')
    await emit(header.parse({ type: 'HEADER', format: 'blobbus-reader-index-v1', scope, assurance: 'CANONICAL_IDENTITIES_AND_OCCURRENCES' }))
    const range = `p.context_id=$1 AND b.canonical AND b.finalized AND b.number BETWEEN $2 AND $3`
    const queries = [
      ['PUBLICATION', `SELECT b.number::text AS block,'0x'||encode(b.block_hash,'hex') AS "blockHash",'0x'||encode(p.tx_hash,'hex') AS "transactionHash",
        p.transaction_index::text AS "transactionIndex",p.log_index::text AS "logIndex",p.transport,p.direct_call AS "directCall",
        '0x'||encode(p.publisher,'hex') AS publisher,p.advertised,pc.availability,pc.structure_status AS "structureStatus"
        FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        JOIN reader.publication_contents pc ON pc.publication_id=p.id WHERE ${range} ORDER BY b.number,p.transaction_index,p.log_index,p.tx_hash`],
      ['EVENT', `SELECT DISTINCT '0x'||encode(e.event_id,'hex') AS "eventId",'0x'||encode(l.lane_id,'hex') AS "laneId",e.sequence::text,
        '0x'||encode(e.previous_event_id,'hex') AS "previousEventId",'0x'||encode(e.payload_hash,'hex') AS "payloadHash",
        '0x'||encode(e.schema_id,'hex') AS "schemaId",e.event_type AS "eventType",e.created_at_ms::text AS "createdAtMs",e.service_class AS "serviceClass"
        FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        JOIN reader.event_occurrences o ON o.publication_id=p.id JOIN reader.event_contents e ON e.context_id=o.context_id AND e.event_id=o.event_id
        JOIN reader.lanes l ON l.id=e.lane_pk WHERE ${range} ORDER BY "eventId"`],
      ['OCCURRENCE', `SELECT '0x'||encode(o.event_id,'hex') AS "eventId",'0x'||encode(p.tx_hash,'hex') AS "transactionHash",
        '0x'||encode(b.block_hash,'hex') AS "blockHash",b.number::text AS block,p.log_index::text AS "logIndex",o.record_index AS "recordIndex",
        '0x'||encode(s.signature_hash,'hex') AS "signatureHash",o.record_result AS "recordResult",o.authentic_authorized AS "authenticAuthorized"
        FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        JOIN reader.event_occurrences o ON o.publication_id=p.id JOIN reader.event_signatures s ON s.id=o.signature_id
        WHERE ${range} ORDER BY o.event_id,b.number,p.log_index,o.record_index,p.tx_hash`],
      ['CHECKPOINT', `SELECT '0x'||encode(cp.checkpoint_id,'hex') AS "checkpointId",'0x'||encode(l.lane_id,'hex') AS "laneId",
        cp.last_sequence::text AS "lastSequence",'0x'||encode(cp.last_event_id,'hex') AS "lastEventId",cp.issued_at_ms::text AS "issuedAtMs",
        cp.authorized,'0x'||encode(o.signature,'hex') AS signature,'0x'||encode(p.tx_hash,'hex') AS "transactionHash",
        '0x'||encode(p.block_hash,'hex') AS "blockHash",b.number::text AS block,p.log_index::text AS "logIndex"
        FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
        JOIN reader.checkpoint_occurrences o ON o.publication_id=p.id JOIN reader.checkpoint_contents cp ON cp.context_id=o.context_id AND cp.checkpoint_id=o.checkpoint_id
        JOIN reader.lanes l ON l.id=cp.lane_pk WHERE ${range} ORDER BY cp.checkpoint_id,b.number,p.log_index,p.tx_hash`],
    ] as const
    for (const [type, query] of queries) {
      await client.query('DECLARE index_rows NO SCROLL CURSOR FOR ' + query, [ctx, scope.firstBlock, scope.throughBlock])
      let rows = 0n
      for (;;) {
        const page = await client.query('FETCH FORWARD 256 FROM index_rows')
        if (!page.rowCount) break
        for (const value of page.rows) { await emit({ type, ...value }); rows++ }
      }
      await client.query('CLOSE index_rows'); counts[type] = String(rows)
    }
    const sha = digest.digest('hex')
    await file.writeFile(canonical({ type: 'END', records: count, sha256: sha, counts }) + '\n'); await file.sync()
    await client.query('COMMIT')
    return { scope, sha256: sha, records: count, counts }
  } finally {
    try { if (client) { await client.query('ROLLBACK').catch(() => {}); client.release() } }
    finally { await file.close() }
  }
}

/** Read from one descriptor, checking exact stream bytes before returning a digest. */
export async function readReaderIndex(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat({ bigint: true })
    if (!info.isFile() || info.uid !== BigInt(process.getuid!()) || (info.mode & 0o077n) !== 0n) throw new Error('UNSAFE_READER_INDEX')
    const digest = createHash('sha256')
    let pending = Buffer.alloc(0), records = 0, scope: IndexScope | undefined, result: { sha256: string; records: number; counts: Record<string,string> } | undefined
    const counts: Record<string, string> = { PUBLICATION: '0', EVENT: '0', OCCURRENCE: '0', CHECKPOINT: '0' }
    let section = -1, previous = ''
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      pending = Buffer.concat([pending, Buffer.from(chunk)])
      let end
      while ((end = pending.indexOf(10)) !== -1) {
        if (result || end > 16384) throw new Error('INVALID_READER_INDEX')
        const line = pending.subarray(0,end+1), value = parseExactJson(line,16385)
        pending = pending.subarray(end+1)
        const type = z.object({ type: z.string() }).parse(value).type
        if (!scope) { scope = header.parse(value).scope }
        else if (type !== 'END') {
          const next = Object.keys(counts).indexOf(type)
          if (next < section || next < 0) throw new Error('INVALID_READER_INDEX')
          section = next; counts[type] = String(BigInt(counts[type]!) + 1n)
          const key = readerIndexKey(value)
          if (previous && key <= previous) throw new Error('READER_INDEX_ORDER_INVALID')
          previous = key
        }
        if (type === 'END') {
          const footer = z.strictObject({ type: z.literal('END'), sha256, records: z.number().int().positive(), counts: z.record(z.string(),decimal) }).parse(value)
          if (footer.records !== records || footer.sha256 !== digest.digest('hex') || canonical(footer.counts) !== canonical(counts)) throw new Error('READER_INDEX_INTEGRITY_FAILED')
          result = footer
        } else { digest.update(line); records++ }
      }
      if (pending.length > 16384) throw new Error('INVALID_READER_INDEX')
    }
    const after = await file.stat({ bigint: true })
    if (!scope || !result || pending.length || info.size !== after.size || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs)
      throw new Error('READER_INDEX_INCOMPLETE')
    return { scope, ...result }
  } finally { await file.close() }
}
