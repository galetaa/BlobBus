import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { FastifyInstance } from 'fastify'

// The private interface and loopback share one BFF, session store and Next handler.
export async function listenDashboard(api: FastifyInstance, host: string, port: number, withLoopback: boolean) {
  const local: Server[] = []
  if (withLoopback) {
    api.addHook('preClose', async () => {
      await Promise.all(local.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    })
  }
  await api.listen({ host, port })
  if (!withLoopback) return
  const address = api.server.address()
  if (!address || typeof address === 'string') throw Error('TCP_LISTENER_REQUIRED')
  for (const loopback of ['127.0.0.1', '::1']) {
    const server = createServer(api.routing)
    try {
      const listening = once(server, 'listening')
      server.listen(address.port, loopback)
      await listening
      local.push(server)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (loopback === '::1' && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) continue
      throw error
    }
  }
}
