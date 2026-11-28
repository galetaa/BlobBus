import { keccak256 } from 'viem'
import type { Pool } from 'pg'
import { electraBlobMaterial } from '@blobbus/chain'
import { packBlob } from '@blobbus/protocol'
import { dbHex } from '@blobbus/db/transaction'
import { ArchiveError } from '@blobbus/archive'
export async function publisherBlob(db: Pool, ctx: string, id: string) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT b.batch_bytes,b.batch_hash,f.blob_versioned_hash FROM publisher.batches b
    JOIN publisher.nonce_families f ON f.batch_id=b.id
    WHERE b.context_id=$1 AND b.id=$2 AND b.transport='BLOB'
    AND EXISTS(SELECT 1 FROM publisher.tx_attempts t WHERE t.family_id=f.id AND t.tx_hash IS NOT NULL)`,
    [ctx, id],
  )
  if (!row || keccak256(row.batch_bytes) !== dbHex(row.batch_hash))
    throw new ArchiveError('ARCHIVE_CORRUPT')
  const bytes = packBlob(row.batch_bytes),
    m = electraBlobMaterial(bytes)
  if (m.versionedHash !== dbHex(row.blob_versioned_hash))
    throw new ArchiveError('ARCHIVE_CORRUPT')
  return {
    bytes,
    versionedHash: m.versionedHash,
    commitment: m.sidecar.commitment,
    proof: m.sidecar.proof,
  }
}
