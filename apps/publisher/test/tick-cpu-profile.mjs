// Optional CPU sampling is separate from the normal latency campaign.
import { writeFileSync } from 'node:fs'
import { Session } from 'node:inspector/promises'

export async function profileTick(work, output) {
  if (!output) return work()
  const session = new Session()
  session.connect()
  try {
    await session.post('Profiler.enable')
    await session.post('Profiler.start')
    try {
      return await work()
    } finally {
      const { profile } = await session.post('Profiler.stop')
      writeFileSync(output, JSON.stringify(profile), { flag: 'wx' })
    }
  } finally {
    session.disconnect()
  }
}
