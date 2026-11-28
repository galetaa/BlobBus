import { openSync, closeSync, fstatSync, readSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadApplicationManifest,
  parseExactJson,
  sha256Hex,
} from '@blobbus/config'
import { z } from 'zod'

export function readBounded(path: string, limit: number) {
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit)
      throw new Error('INVALID_FILE_SIZE')
    const bytes = Buffer.alloc(stat.size)
    let read = 0
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, null)
      if (n === 0) throw new Error('FILE_CHANGED')
      read += n
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0)
      throw new Error('FILE_CHANGED')
    return bytes
  } finally {
    closeSync(fd)
  }
}
export function readApplication(
  path: string,
  expectedSha256: string,
  schemaDir: string,
) {
  const bytes = readBounded(path, 1048576)
  // Verify the trusted pin before resolving any file references.
  if (sha256Hex(bytes) !== expectedSha256)
    throw new Error('MANIFEST_DIGEST_MISMATCH')
  const refs = z
    .object({
      schemas: z
        .array(
          z.object({
            file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.json$/),
          }),
        )
        .max(256),
    })
    .parse(parseExactJson(bytes, 1048576))
  const files = new Map(
    refs.schemas.map((ref) => [
      ref.file,
      readBounded(join(schemaDir, ref.file), 131072),
    ]),
  )
  return loadApplicationManifest(bytes, expectedSha256, files)
}
