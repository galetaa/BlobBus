import { createHash, randomUUID } from 'node:crypto'
import { open, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { uint64 } from '@blobbus/protocol'
import type { ApplicationManifest } from '@blobbus/config'
import { pinnedDeployment } from '@blobbus/chain'
import { openArchive, type BlobArchive } from '@blobbus/archive'

type Scope = {
  contextId: string
  app: ApplicationManifest
  deployment: ReturnType<typeof pinnedDeployment>
  first: string
  last: string
}
async function copyRange(
  db: Pool,
  scope: Scope,
  source: BlobArchive,
  target: BlobArchive,
  record: (row: unknown) => Promise<void>,
) {
  const { app, deployment, contextId } = scope
  const first = uint64(scope.first),
    last = uint64(scope.last)
  if (
    BigInt(first) > BigInt(last) ||
    BigInt(first) < BigInt(deployment.firstScanBlock)
  )
    throw new Error('INVALID_PROTECTED_RANGE')
  if (source.sharesBucket(target))
    throw new Error('DISTINCT_BACKUP_BUCKET_REQUIRED')
  const c = await db.connect()
  let discard = false
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const {
      rows: [head],
    } = await c.query(
      `SELECT encode(b.block_hash,'hex') AS last_hash
      FROM reader.contexts ctx JOIN reader.scan_cursors s ON s.context_id=ctx.id
      JOIN reader.chain_blocks b ON b.chain_id=ctx.chain_id AND b.number=$1 AND b.canonical AND b.finalized
      JOIN reader.chain_blocks deployment_block ON deployment_block.chain_id=ctx.chain_id AND deployment_block.number=ctx.deployment_start_block AND deployment_block.canonical AND deployment_block.finalized
      WHERE ctx.id=$2 AND ctx.chain_id=$3 AND ctx.app_id=decode($4,'hex') AND ctx.registry=decode($5,'hex')
      AND ctx.deployment_start_block=$6 AND deployment_block.block_hash=decode($7,'hex')
      AND s.manifest_digest=decode($8,'hex') AND s.halted_reason IS NULL AND s.finalized_number>=$1 AND s.last_number>=$1`,
      [
        last,
        contextId,
        String(app.domain.chainId),
        app.appId.slice(2),
        app.domain.verifyingContract.slice(2),
        deployment.firstScanBlock,
        deployment.deploymentBlockHash.slice(2),
        app.digest,
      ],
    )
    if (!head) throw new Error('FINALIZED_RANGE_UNAVAILABLE')
    const {
      rows: [coverage],
    } = await c.query(
      `SELECT count(*)::text AS blocks FROM reader.chain_blocks
      WHERE chain_id=$1 AND canonical AND finalized AND number BETWEEN $2 AND $3`,
      [deployment.chainId, first, last],
    )
    if (BigInt(coverage.blocks) !== BigInt(last) - BigInt(first) + 1n)
      throw new Error('FINALIZED_RANGE_UNAVAILABLE')
    const header = {
      format: 'blobbus-finalized-archive-export-v1',
      genesisHash: deployment.genesisHash,
      chainId: deployment.chainId,
      registry: deployment.registryAddress,
      appId: app.appId,
      applicationSha256: app.digest,
      first,
      last,
      lastHash: '0x' + head.last_hash,
    }
    await record(header)
    await c.query(
      `DECLARE publications_to_copy NO SCROLL CURSOR FOR
      SELECT b.number::text AS block,'0x'||encode(b.block_hash,'hex') AS "blockHash",'0x'||encode(p.tx_hash,'hex') AS "txHash",p.log_index::text AS "logIndex",
        p.advertised->>'versionedHash' AS "versionedHash",pc.verification_evidence->>'versionedHash' AS bound,encode(j.object_sha256,'hex') AS expected
      FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      LEFT JOIN reader.publication_contents pc ON pc.publication_id=p.id
      LEFT JOIN reader.archive_jobs j ON j.content_id=p.id AND j.context_id=p.context_id
      WHERE p.context_id=$1 AND p.transport='BLOB' AND b.canonical AND b.finalized AND b.number BETWEEN $2 AND $3
      ORDER BY b.number,p.transaction_index,p.log_index`,
      [contextId, first, last],
    )
    let occurrences = 0n
    for (;;) {
      const { rows } = await c.query(
        'FETCH FORWARD 32 FROM publications_to_copy',
      )
      if (!rows.length) break
      for (const { expected, bound, ...row } of rows) {
        if (!bound || bound !== row.versionedHash)
          throw new Error('PROTECTED_BLOB_UNVERIFIED')
        const { manifest, bytes } = await source.getBlob(row.versionedHash)
        if (expected !== null && expected !== manifest.sha256)
          throw new Error('PROTECTED_BLOB_DIGEST_MISMATCH')
        await target.put(
          row.versionedHash,
          bytes,
          manifest.commitment,
          manifest.proof,
        )
        const copied = await target.getBlob(row.versionedHash)
        if (!copied.bytes.equals(bytes))
          throw new Error('BACKUP_ARCHIVE_CONTENT_MISMATCH')
        await record({
          ...row,
          sha256: manifest.sha256,
          byteLength: manifest.byteLength,
        })
        occurrences++
      }
    }
    await c.query('COMMIT')
    return { ...header, occurrences: String(occurrences) }
  } catch (error) {
    try {
      await c.query('ROLLBACK')
    } catch {
      discard = true
    }
    throw error
  } finally {
    c.release(discard)
  }
}

export async function exportArchiveRange(
  db: Pool,
  app: ApplicationManifest,
  contextId: string,
  env: (name: string) => string,
) {
  const deployment = pinnedDeployment(app, env)
  const identity = {
    genesisHash: deployment.genesisHash,
    registry: deployment.registryAddress,
    appId: app.appId,
  }
  const output = await realpath(env('BB_ARCHIVE_EXPORT_DIR'))
  const stage = await mkdtemp(join(output, '.bb-range-'))
  const clients: BlobArchive[] = []
  try {
    const source = openArchive(
      env('BB_ARCHIVE_CONFIG_FILE'),
      env('BB_ARCHIVE_CREDENTIAL_FILE'),
      identity,
    )
    clients.push(source)
    const target = openArchive(
      env('BB_ARCHIVE_SECONDARY_CONFIG_FILE'),
      env('BB_ARCHIVE_BACKUP_WRITER_KEY_FILE'),
      identity,
    )
    clients.push(target)
    const file = await open(join(stage, 'inventory.jsonl'), 'wx', 0o600)
    const hash = createHash('sha256')
    let result
    try {
      result = await copyRange(
        db,
        {
          app,
          contextId,
          deployment,
          first: env('BB_ARCHIVE_FIRST_BLOCK'),
          last: env('BB_ARCHIVE_LAST_BLOCK'),
        },
        source,
        target,
        async (row) => {
          const line = JSON.stringify(row) + '\n'
          await file.writeFile(line)
          hash.update(line)
        },
      )
      await file.sync()
    } finally {
      await file.close()
    }
    const path = join(output, 'range-' + randomUUID())
    const directory = await open(stage, 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
    await rename(stage, path)
    const parent = await open(output, 'r')
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
    return { ...result, path, sha256: hash.digest('hex') }
  } finally {
    for (const client of clients) client.close()
    await rm(stage, { recursive: true, force: true })
  }
}
