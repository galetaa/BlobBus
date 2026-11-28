import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import nextImport from 'next'
export async function mountWeb(
  api: FastifyInstance,
  profile: string,
  name: string,
  localHttp = false,
) {
  const next =
    typeof nextImport === 'function' ? nextImport : nextImport.default
  const web = next({
    dir: fileURLToPath(new URL('../web/', import.meta.url)),
    dev: false,
  })
  await web.prepare()
  const handle = web.getRequestHandler()
  api.addHook('onClose', async () => {
    await web.close()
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
    if (!r.url.startsWith('/_next/static/'))
      reply.raw.setHeader('Cache-Control', 'no-store')
    reply.hijack()
    await handle(r.raw, reply.raw)
  })
}
