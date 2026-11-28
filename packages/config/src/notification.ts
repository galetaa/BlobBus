import { z } from 'zod'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const base = z.strictObject({
  revision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  occurredAt: z.iso.datetime(),
})
const shape = {
  event_changed: base.extend({ eventId: hash }),
  lane_blocked: base.extend({ laneId: hash }),
  delivery_ready: base.extend({ laneId: hash }),
  checkpoint_changed: base.extend({ checkpointId: hash }),
  operation_changed: base.extend({ operationId: z.uuid() }),
  system_halted: base.extend({ appId: hash }),
}
const cursor = /^[A-Za-z0-9_.~-]{1,256}$/
function parseFrame(frame: string) {
  if (frame.startsWith(':') && !frame.includes('\n')) return null
  const match = /^id: ([^\n]+)\nevent: ([a-z_]+)\ndata: ([^\n]+)$/.exec(frame)
  if (!match || !cursor.test(match[1]!) || !Object.hasOwn(shape, match[2]!))
    throw new Error('INVALID_NOTIFICATION')
  const kind = match[2] as keyof typeof shape
  return { id: match[1]!, kind, data: shape[kind].parse(JSON.parse(match[3]!)) }
}
export async function* notificationFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) {
        if (pending || decoder.decode())
          throw new Error('INCOMPLETE_NOTIFICATION')
        return
      }
      pending += decoder.decode(next.value, { stream: true })
      pending = pending.replaceAll('\r\n', '\n')
      let end
      while ((end = pending.indexOf('\n\n')) !== -1) {
        if (end > 2048) throw new Error('INVALID_NOTIFICATION')
        const frame = pending.slice(0, end)
        pending = pending.slice(end + 2)
        yield parseFrame(frame)
      }
      if (pending.length > 2048) throw new Error('INVALID_NOTIFICATION')
    }
  } finally {
    try {
      await reader.cancel()
    } finally {
      reader.releaseLock()
    }
  }
}
