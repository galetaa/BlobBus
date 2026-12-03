import { createHash } from 'node:crypto'
import { z } from 'zod'
import { bytes32, uint64 } from '@blobbus/protocol'
import { offeredCursor } from './workload.js'

export interface CohortCheckpointFile {
  json: string
  sha256: string
}
export interface CohortPause {
  requested(): boolean
  // Return 'continue' for a periodic snapshot during an uninterrupted run.
  save(file: CohortCheckpointFile): void | 'continue' | Promise<void | 'continue'>
}
export interface CohortResume extends CohortCheckpointFile {
  // Exact UTF-8 bytes of previously yielded data rows, each followed by LF.
  // The manifest and the terminal rows are outside the cohort hash.
  prefix: Iterable<Uint8Array> | AsyncIterable<Uint8Array>
}

const hash = z.string().regex(/^[0-9a-f]{64}$/)
const nonnegative = z.number().int().nonnegative()
const header = z.object({ producer: z.string(), streamId: z.string(), expectedEventId: z.string() })
// Keep the original object's field order. The signer verification on restore
// checks the complete envelope under the reconstructed fixture manifest.
const heldEnvelope = z.custom<z.infer<typeof header>>(v => header.safeParse(v).success)
const held = z.strictObject({
  kind: z.literal('offered'),
  ordinal: z.number().int().positive(),
  offeredAtMs: nonnegative,
  cohort: z.string(),
  envelope: heldEnvelope,
  generatedAtMs: nonnegative,
  injection: z.literal('RELEASE_WITHHELD'),
})
export type HeldOffer = z.infer<typeof held>
const cursorSchema = z.strictObject({
  format: z.literal('bb1-cohort-cursor-v1'),
  inputSha256: hash,
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('offered'), cursor: offeredCursor }),
    z.strictObject({ kind: z.literal('preloaded'), index: nonnegative }),
  ]),
  tips: z.array(z.tuple([z.string().transform(bytes32), z.string().transform(uint64), z.string().transform(bytes32)])),
  duplicateOffset: z.string(),
  invalidOffset: z.string(),
  pending: held.nullable(),
  rows: nonnegative,
  rowBytes: nonnegative,
  rowsSha256: hash,
})
export type CohortCursor = z.input<typeof cursorSchema>

export function encodeCursor(data: CohortCursor): CohortCheckpointFile {
  const json = JSON.stringify(data)
  return { json, sha256: createHash('sha256').update(json).digest('hex') }
}

export async function restoreCursor(resume: CohortResume, inputSha256: string, laneCount: number) {
  // Include one maximum-sized hex envelope and fixed state per fixture lane.
  if (typeof resume.json !== 'string' || Buffer.byteLength(resume.json) > 32768 + laneCount * 256)
    throw Error('COHORT_CURSOR_TOO_LARGE')
  if (createHash('sha256').update(resume.json).digest('hex') !== resume.sha256)
    throw Error('COHORT_CURSOR_HASH_MISMATCH')
  const data = cursorSchema.parse(JSON.parse(resume.json))
  if (data.inputSha256 !== inputSha256 || data.tips.length > laneCount)
    throw Error('COHORT_CURSOR_INPUT_MISMATCH')
  // Native OpenSSL hash objects have no portable serialization. Rehash the
  // committed prefix as a bounded stream and authenticate it before emitting.
  const hashState = createHash('sha256')
  let rows = 0, byteLength = 0
  for await (const chunk of resume.prefix) {
    if (!(chunk instanceof Uint8Array)) throw Error('INVALID_COHORT_PREFIX')
    byteLength += chunk.byteLength
    if (byteLength > data.rowBytes) throw Error('COHORT_PREFIX_MISMATCH')
    hashState.update(chunk)
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, at + 1)) rows++
    if (rows > data.rows) throw Error('COHORT_PREFIX_MISMATCH')
  }
  if (rows !== data.rows || byteLength !== data.rowBytes || hashState.copy().digest('hex') !== data.rowsSha256)
    throw Error('COHORT_PREFIX_MISMATCH')
  return { data, hashState }
}
