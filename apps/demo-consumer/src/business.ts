import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import type { CheckedDelivery } from '@blobbus/sdk'

export function applyJob(
  db: DatabaseSync,
  sub: string,
  lane: string,
  { item }: CheckedDelivery,
) {
  const e = item.event
  const p = z
    .record(z.string(), z.string())
    .parse(parseExactJson(Buffer.from(e.payload.slice(2), 'hex'), 8192))
  const key = [sub, e.appId, p.jobId!, lane, p.executorId!]
  const id = Buffer.from(item.eventId.slice(2), 'hex')
  if (e.eventType === 1) {
    const inserted = db
      .prepare(
        `INSERT INTO jobs(subscription_id,app_id,job_id,lane_key,executor_id,state,task_digest,requested_units,last_event_id)
      VALUES(?,?,?,?,?,'CREATED',?,?,?) ON CONFLICT(subscription_id,app_id,job_id) DO NOTHING`,
      )
      .run(...key, p.taskDigest!, p.requestedUnits!, id)
    if (!inserted.changes) throw new Error('JOB_ALREADY_EXISTS')
    return
  }
  const target =
    ' WHERE subscription_id=? AND app_id=? AND job_id=? AND lane_key=? AND executor_id=?'
  let changes
  switch (e.eventType) {
    case 2:
      changes = db
        .prepare(
          "UPDATE jobs SET state='STARTED',started_at_ms=?,last_event_id=?" +
            target +
            " AND state='CREATED'",
        )
        .run(p.startedAtMs!, id, ...key).changes
      break
    case 3:
      changes = db
        .prepare(
          "UPDATE jobs SET state='COMPLETED',finished_at_ms=?,result_digest=?,consumed_units=?,last_event_id=?" +
            target +
            " AND state='STARTED'",
        )
        .run(
          p.finishedAtMs!,
          p.resultDigest!,
          p.consumedUnits!,
          id,
          ...key,
        ).changes
      break
    case 4:
      changes = db
        .prepare(
          "UPDATE jobs SET state='FAILED',finished_at_ms=?,error_code=?,last_event_id=?" +
            target +
            " AND state='STARTED'",
        )
        .run(p.finishedAtMs!, p.errorCode!, id, ...key).changes
      break
    default:
      throw new Error('UNSUPPORTED_JOB_EVENT')
  }
  if (changes !== 1) throw new Error('INVALID_JOB_TRANSITION')
}
