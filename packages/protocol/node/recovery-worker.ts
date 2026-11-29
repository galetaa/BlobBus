import { parentPort } from 'node:worker_threads'
import { matchesProducer } from '@blobbus/protocol'

const port = parentPort
if (!port) throw new Error('RECOVERY_WORKER_REQUIRED')
port.on('message', async (tuples: Parameters<typeof matchesProducer>[]) => {
  const results = []
  for (const tuple of tuples) results.push(await matchesProducer(...tuple))
  port.postMessage(results)
})
