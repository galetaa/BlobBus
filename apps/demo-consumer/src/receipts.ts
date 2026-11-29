import Fastify from 'fastify'
import { timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { consumerReceipt } from '@blobbus/config/publication'

export async function serveReceipts(
  file: string,
  sub: string,
  appId: string,
  key: string,
) {
  // An independent read-only connection sees only committed inbox and projection rows.
  const db = new DatabaseSync(file, { readOnly: true })
  const api = Fastify({ logger: false, bodyLimit: 1024 })
  api.addHook('onClose', async () => {
    db.close()
  })
  try {
    const receipt = db.prepare(`
      SELECT i.local_commit_id AS commitId, i.committed_at AS committedAt,
        i.sequence, j.state AS jobState, EXISTS (
          SELECT 1 FROM ack_outbox a WHERE a.local_commit_id=i.local_commit_id AND a.state='ACKNOWLEDGED'
        ) AS acknowledged
      FROM inbox i JOIN jobs j ON j.subscription_id=i.subscription_id AND j.lane_key=i.lane_key
        AND j.app_id=? AND j.job_id=json_extract(CAST(i.payload AS TEXT),'$.jobId')
      WHERE i.subscription_id=? AND i.event_id=?
    `)
    const bearer = Buffer.from(
      'Bearer ' +
        z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .parse(key),
    )
    api.get<{
      Params: { eventId: string }
      Querystring: Record<string, unknown>
    }>('/v1/receipts/:eventId', async (r, reply) => {
      const supplied = Buffer.from(r.headers.authorization ?? '')
      if (
        supplied.length !== bearer.length ||
        !timingSafeEqual(supplied, bearer)
      )
        return reply.code(403).send()
      const id = z
        .string()
        .regex(/^0x[0-9a-f]{64}$/)
        .safeParse(r.params.eventId)
      if (!id.success || Object.keys(r.query).length)
        return reply.code(400).send()
      const row = receipt.get(appId, sub, Buffer.from(id.data.slice(2), 'hex'))
      return consumerReceipt.parse(
        row
          ? {
              ...row,
              state: 'APPLIED',
              eventId: id.data,
              acknowledged: row.acknowledged === 1,
            }
          : { state: 'WAITING' },
      )
    })
    const url = await api.listen({ host: '127.0.0.1', port: 0 })
    return { port: Number(new URL(url).port), close: () => api.close() }
  } catch (error) {
    await api.close()
    throw error
  }
}
