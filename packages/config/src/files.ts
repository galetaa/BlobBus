import { readBounded } from './read-bounded.js'
export { readBounded } from './read-bounded.js'
import { join } from 'node:path'
import { loadApplicationManifest, parseExactJson, sha256Hex } from './index.js'
import { z } from 'zod'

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
