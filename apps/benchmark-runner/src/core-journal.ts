import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync, fsyncSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { json } from './core-profile.js'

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
    this.byteLength += bytes.length
    while (this.fd !== undefined && pos < bytes.length)
      pos += writeSync(this.fd, bytes, pos, bytes.length - pos)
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
