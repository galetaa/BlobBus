import {
  openArchive,
  type ArchiveContext,
  type BlobArchive,
} from '@blobbus/archive'
import type { BlobSource } from './retrieve.js'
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
  if (!Buffer.isBuffer(row?.retained_blob))
    throw new ArchiveError('ARCHIVE_UNAVAILABLE')
  const m = evidence.parse(row.verification_evidence)
  if (m.versionedHash !== row.advertised.versionedHash)
    throw new ArchiveError('ARCHIVE_CORRUPT')
  return { ...m, bytes: row.retained_blob }
}

export function readerArchives(
  identity: ArchiveContext,
  env: Readonly<Record<string, string | undefined>>,
) {
  const available = new Map<string, BlobSource>([
    ['network', { name: 'network' }],
  ])
  const clients: BlobArchive[] = []
  try {
    for (const [name, prefix] of [
      ['archive/s3', 'BB_ARCHIVE_'],
      ['archive/secondary', 'BB_ARCHIVE_SECONDARY_'],
    ] as const) {
      const config = env[prefix + 'CONFIG_FILE'],
        key = env[prefix + 'CREDENTIAL_FILE']
      if (!config && !key) continue
      if (!config || !key) throw new Error('MISSING_ARCHIVE_CONFIGURATION')
      const client = openArchive(config, key, identity)
      clients.push(client)
      available.set(name, { name, client })
    }
    const order = env.BB_BLOB_SOURCE_ORDER?.split(',') ?? [...available.keys()]
    if (
      new Set(order).size !== available.size ||
      order.length !== available.size ||
      order.some((n) => !available.has(n))
    )
      throw new Error('INVALID_BLOB_SOURCE_ORDER')
    return {
      sources: order.map((n) => available.get(n)!),
      close: () => clients.forEach((c) => c.close()),
    }
  } catch (e) {
    clients.forEach((c) => c.close())
    throw e
  }
}
