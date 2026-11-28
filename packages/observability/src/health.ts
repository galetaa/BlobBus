import type { FastifyInstance, FastifyRequest } from 'fastify'

export type Unready =
  | 'LOCAL_STORE_UNAVAILABLE'
  | 'AUTH_STORE_UNAVAILABLE'
  | 'CONTROL_STORE_UNAVAILABLE'
  | 'PRODUCER_UNAVAILABLE'
  | 'DEPENDENCY_UNAVAILABLE'
  | 'SCAN_HALTED'
  | 'CONTEXT_MISMATCH'
  | 'CHAIN_SOURCE_UNAVAILABLE'

export function healthRoutes(
  app: FastifyInstance,
  role: string,
  probe: () => Promise<Unready | undefined>,
  accepts?: (request: FastifyRequest) => boolean,
) {
  let inFlight: Promise<Unready | undefined> | undefined
  app.get('/health/live', async () => ({ state: 'LIVE', role }))
  app.get('/health/ready', async (r, reply) => {
    if (accepts && !accepts(r))
      return reply
        .code(403)
        .send({
          state: 'UNREADY',
          role,
          reason: 'PROBE_CONFIGURATION_MISMATCH',
          requestId: r.id,
        })
    // Bound concurrent database work even if a dependency stops responding.
    if (!inFlight)
      inFlight = Promise.resolve()
        .then(probe)
        .catch(() => 'DEPENDENCY_UNAVAILABLE' as const)
        .finally(() => {
          inFlight = undefined
        })
    let timer: NodeJS.Timeout | undefined
    try {
      const reason = await Promise.race([
        inFlight,
        new Promise<Unready>((done) => {
          timer = setTimeout(() => done('DEPENDENCY_UNAVAILABLE'), 5000)
        }),
      ])
      if (reason)
        return reply
          .code(503)
          .header('Retry-After', '1')
          .send({ state: 'UNREADY', role, reason, requestId: r.id })
      return { state: 'READY', role, requestId: r.id }
    } finally {
      clearTimeout(timer)
    }
  })
}
