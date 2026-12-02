import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { canonical } from './operations-plans.ts'
import { readReaderIndex, readerIndexKey } from './reader-index.ts'

/** The first pass validates the format; this pass pins the same exact stream. */
async function* records(path: string, expected: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || (before.mode & 0o077n) !== 0n) throw new Error('UNSAFE_READER_INDEX')
    const hash = createHash('sha256')
    let pending = Buffer.alloc(0), ended = false
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      pending = Buffer.concat([pending, Buffer.from(chunk)])
      let end
      while ((end = pending.indexOf(10)) !== -1) {
        if (ended || end > 16384) throw new Error('INVALID_READER_INDEX')
        const line = pending.subarray(0,end + 1), value = parseExactJson(line,16385)
        pending = pending.subarray(end + 1)
        const type = z.object({ type: z.string() }).parse(value).type
        if (type === 'END') { if (hash.digest('hex') !== expected) throw new Error('READER_INDEX_CHANGED'); ended = true }
        else {
          hash.update(line)
          if (type !== 'HEADER') yield { key: readerIndexKey(value), type, value }
        }
      }
      if (pending.length > 16384) throw new Error('INVALID_READER_INDEX')
    }
    const after = await file.stat({ bigint: true })
    if (!ended || pending.length || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('READER_INDEX_CHANGED')
  } finally { await file.close() }
}

/** Complete streaming merge; JSON output includes a bounded sample, optional
 * JSONL contains EVERY difference (including changed classification/metadata). */
export async function compareReaderIndexes(leftPath: string, rightPath: string, output?: string) {
  const left = await readReaderIndex(leftPath), right = await readReaderIndex(rightPath)
  if (canonical(left.scope) !== canonical(right.scope)) throw new Error('INDEX_COMPARISON_SCOPE_MISMATCH')
  const a = records(leftPath,left.sha256), b = records(rightPath,right.sha256)
  let file: FileHandle | undefined, finished = false, total = 0n, added = 0n, removed = 0n, changed = 0n
  const sample: unknown[] = [], digest = createHash('sha256')
  const emit = async (value: unknown) => { const line = canonical(value) + '\n'; digest.update(line); if (file) await file.writeFile(line) }
  try {
    if (output) file = await open(output,'wx',0o600)
    await emit({ type: 'HEADER', format: 'blobbus-reader-index-diff-v1', scope: left.scope, leftSha256: left.sha256, rightSha256: right.sha256 })
    let x = await a.next(), y = await b.next()
    while (!x.done || !y.done) {
      let difference: unknown
      if (x.done || (!y.done && y.value.key < x.value.key)) {
        difference = { type: 'ADDED', key: y.value!.key, section: y.value!.type, right: y.value!.value }; added++; y = await b.next()
      } else if (y.done || x.value.key < y.value.key) {
        difference = { type: 'REMOVED', key: x.value.key, section: x.value.type, left: x.value.value }; removed++; x = await a.next()
      } else {
        if (canonical(x.value.value) !== canonical(y.value.value)) {
          difference = { type: 'CHANGED', key: x.value.key, section: x.value.type, left: x.value.value, right: y.value.value }; changed++
        }
        x = await a.next(); y = await b.next()
      }
      if (difference) { total++; if (sample.length < 100) sample.push(difference); await emit(difference) }
    }
    const sha256 = digest.digest('hex'), counts = { total: String(total), added: String(added), removed: String(removed), changed: String(changed) }
    if (file) { await file.writeFile(canonical({ type: 'END', sha256, ...counts }) + '\n'); await file.sync() }
    finished = true
    return { state: total === 0n ? 'MATCH' as const : 'DIFFERENT' as const, scope: left.scope, left, right,
      differences: { ...counts, sample, sampleTruncated: total > BigInt(sample.length), ...(output ? { path: output, sha256, complete: true } : {}) } }
  } finally {
    await a.return(); await b.return(); await file?.close()
    if (file && !finished) await unlink(output!)
  }
}
