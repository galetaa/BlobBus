import { join } from 'node:path'
import { z } from 'zod'
import { ArchiveError, type ArchiveContext } from '@blobbus/archive'
import { parseExactJson, sha256Hex } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { verifyElectraBlob } from '@blobbus/chain'
import type { BlobSource } from '../../../apps/reader/dist/retrieve.js'

const hash = z.string().regex(/^0x01[0-9a-f]{62}$/), proof = z.string().regex(/^0x[0-9a-f]{96}$/)
const metadata = z.strictObject({ versionedHash: hash, sha256: z.string().regex(/^[0-9a-f]{64}$/), commitment: proof, proof })
/** Consumes the verified raw object format produced by full-backup restore. */
export function localRecoveryArchive(directory: string, context: ArchiveContext): BlobSource {
  return { name: 'archive/secondary', client: { async getBlob(input: string) {
    const expected = hash.parse(input), name = expected.slice(2)
    let bytes: ReturnType<typeof readBounded>, info: z.infer<typeof metadata>
    try {
      info = metadata.parse(parseExactJson(readBounded(join(directory, name + '.json'), 2048), 2048))
      bytes = readBounded(join(directory, name + '.blob'), 131072)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ArchiveError('ARCHIVE_MISSING')
      throw new ArchiveError('ARCHIVE_CORRUPT')
    }
    try {
      if (info.versionedHash !== expected || bytes.length !== 131072 || sha256Hex(bytes) !== info.sha256) throw new Error('ARCHIVE_BINDING_MISMATCH')
      verifyElectraBlob(bytes, Buffer.from(info.commitment.slice(2), 'hex'), Buffer.from(info.proof.slice(2), 'hex'), expected)
    } catch { throw new ArchiveError('ARCHIVE_CORRUPT', sha256Hex(bytes), { kind: 'BLOB', bytes, commitment: info.commitment, proof: info.proof }) }
    return { bytes, manifest: { ...info, context, format: 'BB-1/electra-blob/v1' as const, byteLength: 131072 as const } }
  } } }
}
