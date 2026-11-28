import type { Pool } from 'pg'
import { z } from 'zod'
import { ArchiveError } from '@blobbus/archive'
const hex48 = z.string().regex(/^0x[0-9a-f]{96}$/)
const evidence = z.object({
  versionedHash: z.string().regex(/^0x01[0-9a-f]{62}$/),
  commitment: hex48,
  proof: hex48,
})
export async function readerBlob(db: Pool, ctx: string, id: string) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT pc.retained_blob,pc.verification_evidence,p.advertised FROM reader.publication_contents pc
    JOIN reader.publications p ON p.id=pc.publication_id WHERE p.context_id=$1 AND p.id=$2 AND p.transport='BLOB'`,
    [ctx, id],
  )
  if (!row?.retained_blob) throw new ArchiveError('ARCHIVE_UNAVAILABLE')
  const m = evidence.parse(row.verification_evidence)
  if (m.versionedHash !== row.advertised.versionedHash)
    throw new ArchiveError('ARCHIVE_CORRUPT')
  return { ...m, bytes: row.retained_blob as Buffer }
}
