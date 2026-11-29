import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

// Next's production static directory contains public build artifacts only.
const types: Readonly<Record<string, string>> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
}
const prefix = '/_next/static/'
function safeSegment(segment: string) {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('%') &&
    !Array.from(segment).some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  )
}

/** Resolve only public Next build files; never fall back to an SSR page. */
export async function webAsset(root: string, requestTarget: string) {
  const path = requestTarget.split('?', 1)[0] ?? ''
  if (!path.startsWith(prefix)) return undefined
  let segments: string[]
  try {
    segments = path.slice(prefix.length).split('/').map(decodeURIComponent)
  } catch {
    return undefined
  }
  if (!segments.every(safeSegment)) return undefined
  const type = types[extname(segments.at(-1) ?? '').toLowerCase()]
  if (!type) return undefined
  try {
    const base = await realpath(root)
    const filename = await realpath(resolve(base, ...segments))
    const within = relative(base, filename)
    if (
      !within ||
      within === '..' ||
      within.startsWith('..' + sep) ||
      isAbsolute(within)
    )
      return undefined
    const info = await stat(filename)
    if (!info.isFile()) return undefined
    return { filename, type, size: info.size }
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      return undefined
    throw error
  }
}
