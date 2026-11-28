import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'
// A worker which loses its connection loses its stand lock. A replacement can
// rebuild the same RUNNING operation from immutable inputs after restart.
export function benchmarkWorker(
  api: FastifyInstance,
  pool: Pool,
  lock: string,
  next: (c: PoolClient, signal: AbortSignal) => Promise<boolean>,
) {
  let active: Promise<void> | undefined,
    closing = false,
    timer: ReturnType<typeof setInterval>
  const shutdown = new AbortController()
  async function drain() {
    const c = await pool.connect()
    const disconnected = new AbortController()
    const signal = AbortSignal.any([shutdown.signal, disconnected.signal])
    let broken = false
    const lost = () => {
      broken = true
      disconnected.abort()
    }
    c.on('error', lost)
    try {
      const { rows } = await c.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) acquired',
        [lock],
      )
      if (rows[0].acquired) {
        try {
          while (!closing && !broken && (await next(c, signal))) {
            /* drain backlog */
          }
        } finally {
          if (!broken)
            await c.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
              lock,
            ])
        }
      }
    } catch (error) {
      broken = true
      throw error
    } finally {
      c.removeListener('error', lost)
      c.release(broken)
    }
  }
  function wake() {
    if (!active && !closing)
      active = drain()
        .catch(() => api.log.warn('Benchmark queue unavailable'))
        .finally(() => {
          active = undefined
        })
  }
  api.addHook('onReady', async () => {
    timer = setInterval(wake, 2000)
    timer.unref()
    wake()
  })
  api.addHook('onClose', async () => {
    closing = true
    shutdown.abort()
    clearInterval(timer)
    await active
  })
  return wake
}
