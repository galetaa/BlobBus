import { constants, openSync, closeSync, fstatSync, readSync } from 'node:fs'

export function readBounded(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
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
