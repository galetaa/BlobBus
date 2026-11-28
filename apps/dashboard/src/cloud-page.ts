import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { AuthError } from './password.js'

export const pageQuery = z.strictObject({
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .refine((n) => n <= 200)
    .optional(),
  cursor: z.string().max(1400).optional(),
})
const cursorPosition = z.tuple([
  z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
  z.uuid(),
])
export const updatedTime = `to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export function stable(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(stable)
  if (input && typeof input === 'object')
    return Object.fromEntries(
      Object.entries(input)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    )
  return input
}

export class CloudPage {
  constructor(
    private readonly scope: unknown[],
    private readonly sign: (value: string) => Buffer,
  ) {}
  private mac(raw: string) {
    return this.sign(JSON.stringify(stable([...this.scope, raw])))
  }
  after(cursor?: string) {
    if (!cursor) return
    try {
      const [raw, mac, ...extra] = cursor.split('.')
      if (
        !raw ||
        !mac ||
        extra.length ||
        !timingSafeEqual(this.mac(raw), Buffer.from(mac, 'base64url'))
      )
        throw Error()
      return cursorPosition.parse(
        JSON.parse(Buffer.from(raw, 'base64url').toString()),
      )
    } catch {
      throw new AuthError(400, 'INVALID_CURSOR')
    }
  }
  result<T extends { id: string; updatedAt: string }>(
    rows: T[],
    limit: number,
  ) {
    const items = rows.slice(0, limit)
    if (rows.length <= limit)
      return { items, consistency: 'LIVE', hasMore: false }
    const last = items[items.length - 1]!
    const raw = Buffer.from(JSON.stringify([last.updatedAt, last.id])).toString(
      'base64url',
    )
    return {
      items,
      consistency: 'LIVE',
      hasMore: true,
      nextCursor: raw + '.' + this.mac(raw).toString('base64url'),
    }
  }
}
