import { once } from 'node:events'
import type { Server } from 'node:http'

// The listening child reports its actual bound port. A lost launcher closes
// the service through the same graceful path as SIGTERM.
export async function waitForHttpShutdown(
  server: Server,
  close: () => Promise<unknown>,
) {
  const stopped = once(server, 'close')
  const stop = () => {
    void close()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  process.once('disconnect', stop)
  try {
    if (process.env.BB_SUPERVISED === '1' && !process.connected) stop()
    else if (process.send) {
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('TCP_LISTENER_REQUIRED')
      process.send(
        { state: 'LISTENING', port: address.port },
        (error: Error | null) => {
          if (error) stop()
        },
      )
    }
    await stopped
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    process.off('disconnect', stop)
  }
}
