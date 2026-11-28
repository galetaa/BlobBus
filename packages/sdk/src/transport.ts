import { parseExactJson } from '@blobbus/config'
export class BodyReadFailure extends Error {}
export async function readJson(
  response: Response,
  limit: number,
): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing response')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw new BodyReadFailure()
      })
      if (done) break
      length += value.length
      if (length > limit) {
        await reader.cancel()
        throw new Error('Response exceeds bound')
      }
      chunks.push(value)
    }
    return parseExactJson(Buffer.concat(chunks), limit)
  } finally {
    reader.releaseLock()
  }
}
export function serviceOrigin(
  origin: string,
  bearer: string,
  timeoutMs: number,
) {
  const url = new URL(origin)
  if (
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !bearer ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  )
    throw new Error('Invalid service route')
  return url.origin
}
