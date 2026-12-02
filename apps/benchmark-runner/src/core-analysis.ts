import { observedEvent, PublicationLedger } from './publication-ledger.js'
// Bind per-record service, batch sizes and older payload denominators to the
// journals declared by the authenticated simulation result.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { join } from 'node:path'
import { z } from 'zod'
import { fingerprint } from '@blobbus/config/benchmark-view'
import { projectAnalysis } from '@blobbus/config/benchmark-analysis'

const observations = z
  .object({
    uniqueFinalized: z.number().int().nonnegative(),
    finalizedEventIdsSha256: fingerprint,
    uniqueFinalizedPayloadBytes: z.number().int().nonnegative().optional(),
  })
  .passthrough()
const name = z.string().regex(/^[a-z0-9_]+(?:\.(?:[0-9]+|fixed)){0,2}(?:\.selected)?$/)
const legacy = z
  .object({
    files: z.array(
      z.object({
        file: z.string(),
        sha256: fingerprint,
        lines: z.number().int().nonnegative(),
      }),
    ),
    results: z
      .array(
        z
          .object({
            preset: name,
            configuration: z.object({ journal: name }).optional(),
            warmup: observations,
            steady: observations,
          })
          .passthrough(),
      )
      .max(100),
  })
  .passthrough()
async function readJournal(
  path: string,
  ref: { sha256: string; lines: number },
  policy: z.infer<typeof legacy>['results'][number],
) {
  const hash = createHash('sha256'),
    totals = { warmup: 0, steady: 0 },
    ids = { warmup: new Set<string>(), steady: new Set<string>() }
  const ledger = new PublicationLedger()
  const file = createReadStream(path),
    unzip = createGunzip()
  file.on('error', (e) => unzip.destroy(e))
  file.on('data', (chunk) => hash.update(chunk))
  unzip.setEncoding('utf8')
  file.pipe(unzip)
  let tail = '',
    lines = 0
  try {
    for await (const part of unzip) {
      const rows = (tail + part.toString('utf8')).split('\n')
      tail = rows.pop()!
      if (tail.length > 1048576) throw Error('Invalid journal line')
      for (const line of rows) {
        if (++lines > ref.lines || line.length > 1048576)
          throw Error('Invalid journal length')
        // Journals from all supported releases serialize kind first. Decode
        // only publication decisions, their receipts, and terminal event rows.
        if (!line.startsWith('{"kind":"EVENT",')) {
          if (
            /^\{"kind":"(?:PREPARED|RPC_ACCEPTED|FINALIZED)",/.test(line) ||
            /^\{"kind":"DECISION","at":[0-9]+,"action":"PUBLISH",/.test(line)
          ) {
            const row = JSON.parse(line)
            ledger.observe(row.kind, row)
          }
          continue
        }
        const e = observedEvent.parse(JSON.parse(line))
        ledger.event(e)
        if (e.finalized === null) continue
        if (
          ids[e.cohort].size >= policy[e.cohort].uniqueFinalized ||
          ids[e.cohort].has(e.id)
        )
          throw Error('Invalid finalized set')
        ids[e.cohort].add(e.id)
        totals[e.cohort] += e.payloadBytes
      }
    }
    if (tail || lines !== ref.lines || hash.digest('hex') !== ref.sha256)
      throw Error('Journal digest mismatch')
    for (const phase of ['warmup', 'steady'] as const) {
      const digest = createHash('sha256')
        .update([...ids[phase]].sort().join('\n') + '\n')
        .digest('hex')
      if (
        ids[phase].size !== policy[phase].uniqueFinalized ||
        digest !== policy[phase].finalizedEventIdsSha256
      )
        throw Error('Finalized set mismatch')
    }
    return { totals, publication: ledger.finish() }
  } finally {
    file.destroy()
    unzip.destroy()
  }
}
export async function analyzeArchived(
  raw: unknown,
  digest: string,
  dir: string,
) {
  const input = legacy.parse(raw)
  const results = []
  for (const p of input.results) {
    const file = (p.configuration?.journal ?? p.preset) + '.jsonl.gz'
    const ref = input.files.find((x) => x.file === file)
    if (!ref) throw Error('Missing policy journal')
    const { totals: bytes, publication } = await readJournal(
      join(dir, file),
      ref,
      p,
    )
    for (const phase of ['warmup', 'steady'] as const) {
      const existing = p[phase].uniqueFinalizedPayloadBytes
      if (existing !== undefined && existing !== bytes[phase])
        throw Error('Payload denominator mismatch')
    }
    results.push({
      ...p,
      publication,
      warmup: { ...p.warmup, uniqueFinalizedPayloadBytes: bytes.warmup },
      steady: { ...p.steady, uniqueFinalizedPayloadBytes: bytes.steady },
    })
  }
  return projectAnalysis({ ...input, results }, digest)
}

export async function readCoreAnalysis(directory: string, digest: string) {
  fingerprint.parse(digest)
  const path = join(directory, 'result.json')
  const parts: Buffer[] = []
  let size = 0
  for await (const part of createReadStream(path)) {
    const bytes = Buffer.from(part)
    size += bytes.length
    if (size > 2097152) throw Error('Result too large')
    parts.push(bytes)
  }
  const raw = Buffer.concat(parts)
  if (createHash('sha256').update(raw).digest('hex') !== digest)
    throw Error('Invalid source')
  return await analyzeArchived(JSON.parse(raw.toString()), digest, directory)
}
