import type { PoolClient } from 'pg'
import type { QuarantineMaterial } from '@blobbus/archive'

// Publications may observe the same body more than once with different KZG evidence.
export async function retainQuarantine(
  c: PoolClient,
  publication: string,
  digest: Buffer,
  material: QuarantineMaterial,
): Promise<string> {
  const identity = [publication, material.kind, digest]
  await c.query(
    `INSERT INTO reader.quarantine_objects(publication_id,kind,object_sha256,raw_bytes)
     VALUES($1,$2,$3,$4) ON CONFLICT(publication_id,kind,object_sha256) DO NOTHING`,
    [...identity, Buffer.from(material.bytes)],
  )
  const {
    rows: [row],
  } = await c.query<{ id: string }>(
    'SELECT id FROM reader.quarantine_objects WHERE publication_id=$1 AND kind=$2 AND object_sha256=$3',
    identity,
  )
  if (!row) throw new Error('QUARANTINE_WRITE_FAILED')
  return row.id
}
