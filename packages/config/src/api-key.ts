import { createHash } from 'node:crypto'
import { z } from 'zod'

const uuid = z.uuid()
export function formatApiKey(id: string, secret: Uint8Array) {
  if (!uuid.safeParse(id).success || secret.length !== 32)
    throw new Error('INVALID_API_KEY')
  return (
    'bbk_' + id.toLowerCase() + '.' + Buffer.from(secret).toString('base64url')
  )
}

export function parseApiBearer(header: string | undefined) {
  const wire = /^Bearer bbk_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(
    header ?? '',
  )
  if (!wire || !uuid.safeParse(wire[1]).success) return null
  const raw = Buffer.from(wire[2]!, 'base64url')
  if (raw.toString('base64url') !== wire[2]) return null
  return { id: wire[1]!, digest: createHash('sha256').update(raw).digest() }
}

// Convert secrets previously stored on disk by pre-R1 clients. Servers accept only the BB-1 wire form.
export function clientApiKey(stored: string) {
  if (parseApiBearer('Bearer ' + stored)) return stored
  const legacy = /^([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(stored)
  if (!legacy) throw new Error('INVALID_API_KEY')
  return formatApiKey(legacy[1]!, Buffer.from(legacy[2]!, 'hex'))
}
