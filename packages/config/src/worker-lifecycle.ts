// A supervised worker finishes its current tick before releasing its database.
export function workerLifecycle() {
  let stopping = process.env.BB_SUPERVISED === '1' && !process.connected
  const stop = () => {
    stopping = true
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.once('disconnect', stop)
  return {
    get stopping() {
      return stopping
    },
    ready() {
      if (process.connected && process.send)
        process.send({ state: 'RUNNING' }, (error: Error | null) => {
          if (error) stop()
        })
    },
    close() {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      process.off('disconnect', stop)
    },
  }
}
