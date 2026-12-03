import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, writeSync, fsyncSync, createReadStream, ftruncateSync, statSync, readSync, mkdirSync, renameSync } from 'node:fs'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { createGunzip, gzipSync } from 'node:zlib'
import { syncDirectory } from './core-stop.js'
import { json } from './core-profile.js'

export interface JournalFrontier {
  file: string
  committed: number
  lines: number
  compressedSha256: string
  rawSha256: string
  pending: Buffer
}

async function* committedBytes(path: string, size: number, hash?: ReturnType<typeof createHash>) {
  if (!size) return
  async function* compressed() {
    for await (const chunk of createReadStream(path, { end: size - 1 })) {
      hash?.update(chunk)
      yield chunk
    }
  }
  yield* Readable.from(compressed()).compose(createGunzip()) as AsyncIterable<Buffer>
}

// Preserve bytes that survived an abrupt exit beyond the last confirmed frontier.
function retainTail(dir: string, file: string, fd: number, start: number, end: number) {
  if (end === start) return
  const path = join(dir, 'journal-tails')
  mkdirSync(path, { mode: 0o700, recursive: true })
  const tmp = join(path, 'pending-' + randomUUID())
  const out = openSync(tmp, 'wx', 0o600)
  const hash = createHash('sha256'), block = Buffer.allocUnsafe(64 * 1024)
  try {
    let pos = start
    while (pos < end) {
      const n = readSync(fd, block, 0, Math.min(block.length, end - pos), pos)
      if (!n) throw Error('JOURNAL_TAIL_CHANGED')
      hash.update(block.subarray(0, n))
      for (let wrote = 0; wrote < n;) wrote += writeSync(out, block, wrote, n - wrote)
      pos += n
    }
    fsyncSync(out)
  } finally { closeSync(out) }
  renameSync(tmp, join(path, file + '.from-' + start + '.' + hash.digest('hex')))
  syncDirectory(path)
  syncDirectory(dir)
}

// Exact bytes authenticated by the cohort cursor, excluding the leading manifest row.
export async function* cohortPrefix(dir: string, frontier: JournalFrontier) {
  let header = true
  async function* bytes() {
    yield* committedBytes(join(dir, frontier.file), frontier.committed)
    yield frontier.pending
  }
  for await (const block of bytes()) {
    if (!header) { yield block; continue }
    const end = block.indexOf(10)
    if (end < 0) continue
    header = false
    yield block.subarray(end + 1)
  }
  if (header) throw Error('MISSING_CHECKPOINT_MANIFEST')
}

// With no directory, measure the exact concatenated gzip stream without writing it.
export class Journal {
  private fd: number | undefined
  byteLength = 0
  private pending: Buffer[] = []
  private length = 0
  private count = 0
  private readonly raw = createHash('sha256')
  private readonly zipped = createHash('sha256')
  constructor(
    private readonly file: string,
    dir?: string,
  ) {
    if (dir !== undefined) this.fd = openSync(join(dir, file), 'wx', 0o600)
  }
  static async reopen(dir: string, name: string, frontier: JournalFrontier) {
    const path = join(dir, name)
    if (frontier.file !== name || !Number.isSafeInteger(frontier.committed) || frontier.committed < 0 ||
        frontier.committed > statSync(path).size || !Buffer.isBuffer(frontier.pending) || frontier.pending.length >= 131072)
      throw Error('INVALID_JOURNAL_FRONTIER')
    const journal = new Journal(name)
    let rows = 0
    function absorb(block: Buffer) {
      journal.raw.update(block)
      for (let i = block.indexOf(10); i >= 0; i = block.indexOf(10, i + 1)) rows++
    }
    for await (const block of committedBytes(path, frontier.committed, journal.zipped)) absorb(block)
    absorb(frontier.pending)
    if (rows !== frontier.lines || journal.raw.copy().digest('hex') !== frontier.rawSha256 ||
        journal.zipped.copy().digest('hex') !== frontier.compressedSha256)
      throw Error('JOURNAL_FRONTIER_MISMATCH')
    journal.fd = openSync(path, 'r+')
    try {
      const end = statSync(path).size
      if (end > frontier.committed) {
        retainTail(dir, name, journal.fd, frontier.committed, end)
        ftruncateSync(journal.fd, frontier.committed)
        fsyncSync(journal.fd)
      }
    }
    catch (error) { closeSync(journal.fd); throw error }
    journal.byteLength = frontier.committed
    journal.length = frontier.pending.length
    journal.pending = journal.length ? [frontier.pending] : []
    journal.count = rows
    return journal
  }
  checkpoint(): JournalFrontier {
    if (this.fd === undefined || this.fd === -1) throw Error('JOURNAL_NOT_OPEN')
    fsyncSync(this.fd)
    return {
      file: this.file, committed: this.byteLength, lines: this.count,
      compressedSha256: this.zipped.copy().digest('hex'), rawSha256: this.raw.copy().digest('hex'),
      pending: Buffer.concat(this.pending, this.length),
    }
  }
  suspend() {
    if (this.fd !== undefined && this.fd !== -1) closeSync(this.fd)
    this.fd = -1
  }
  row(value: unknown) {
    const bytes = Buffer.from(json(value) + '\n')
    this.raw.update(bytes)
    this.count++
    this.pending.push(bytes)
    this.length += bytes.length
    if (this.length >= 131072) this.flush()
  }
  private flush() {
    if (!this.pending.length) return
    const bytes = gzipSync(Buffer.concat(this.pending, this.length))
    let pos = 0
    const start = this.byteLength
    this.byteLength += bytes.length
    while (this.fd !== undefined && pos < bytes.length)
      pos += writeSync(this.fd, bytes, pos, bytes.length - pos, start + pos)
    this.zipped.update(bytes)
    this.pending = []
    this.length = 0
  }
  close() {
    if (this.fd !== -1) {
      try {
        this.flush()
        if (this.fd !== undefined) fsyncSync(this.fd)
      } finally {
        if (this.fd !== undefined) closeSync(this.fd)
        this.fd = -1
      }
    }
  }
  finish() {
    this.close()
    return {
      file: this.file,
      lines: this.count,
      sha256: this.zipped.digest('hex'),
      rawSha256: this.raw.digest('hex'),
    }
  }
}
