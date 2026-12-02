import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import nextImport from 'next'
import { webAsset } from './web-assets.js'
export async function mountWeb(
  api: FastifyInstance,
  profile: string,
  name: string,
  localHttp = false,
) {
  const next =
    typeof nextImport === 'function' ? nextImport : nextImport.default
  const directory = fileURLToPath(new URL('../web/', import.meta.url))
  const web = next({ dir: directory, dev: false })
  await web.prepare()
  const handle = web.getRequestHandler()
  api.addHook('onClose', async () => {
    await web.close()
  })
  // Keep public build assets out of the catch-all SSR handler. A missing
  // chunk must be a real 404, not an HTML page with a JavaScript URL.
  const staticRoot = join(directory, '.next', 'static')
  api.get('/_next/static/*', async (r, reply) => {
    const asset = await webAsset(staticRoot, r.raw.url ?? r.url)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    if (!asset)
      return reply
        .code(404)
        .header('Cache-Control', 'no-store')
        .type('text/plain; charset=utf-8')
        .send('Static asset not found')
    reply.header('Cache-Control', 'public, max-age=31536000, immutable')
    reply.header('Content-Length', String(asset.size))
    reply.type(asset.type)
    return reply.send(createReadStream(asset.filename))
  })
  api.get('/*', async (r, reply) => {
    if (r.url.startsWith('/bff/') || r.url.startsWith('/v1/'))
      return reply
        .code(404)
        .send({
          error: {
            code: 'NOT_FOUND',
            message: 'NOT_FOUND',
            retryable: false,
            requestId: r.id,
            details: {},
          },
        })
    const nonce = randomBytes(18).toString('base64')
    r.raw.headers['x-bb-render-nonce'] = nonce
    r.raw.headers['x-bb-ui-profile'] = profile
    r.raw.headers['x-bb-ui-local-http'] = String(localHttp)
    r.raw.headers['x-bb-ui-name'] = encodeURIComponent(name)
    reply.raw.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'`,
    )
    reply.raw.setHeader('X-Content-Type-Options', 'nosniff')
    reply.raw.setHeader('Referrer-Policy', 'no-referrer')
    reply.raw.setHeader('Cache-Control', 'no-store')
    reply.hijack()
    await handle(r.raw, reply.raw)
  })
}
