// A supervised worker finishes its current tick before releasing its database.
export function workerLifecycle(onStop?: () => void) {
  let announced = false
  let stopping = process.env.BB_SUPERVISED === '1' && !process.connected
  const stop = () => {
    stopping = true
    onStop?.()
  }
  if (stopping) onStop?.()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.once('disconnect', stop)
  return {
    get stopping() {
      return stopping
    },
    ready(port?: number) {
      if (announced || stopping) return
      announced = true
      if (process.connected && process.send)
        process.send(
          { state: 'RUNNING', ...(port === undefined ? {} : { port }) },
          (error: Error | null) => {
            if (error) stop()
          },
        )
    },
    close() {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      process.off('disconnect', stop)
    },
  }
}
