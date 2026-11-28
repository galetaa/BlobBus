import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { ApplyFailure, type ConsumerEvent } from '@blobbus/sdk'
import type { ConsumerProjection } from './projection.js'

export function laneKey(
  e: Pick<
    ConsumerEvent,
    'chainId' | 'registry' | 'appId' | 'producer' | 'producerEpoch' | 'streamId'
  >,
) {
  return JSON.stringify([
    e.chainId,
    e.registry,
    e.appId,
    e.producer,
    e.producerEpoch,
    e.streamId,
  ])
}

const target =
  ' WHERE subscription_id=? AND app_id=? AND job_id=? AND lane_key=? AND executor_id=?'
export const gpuProjection: ConsumerProjection = {
  version: 'gpu-v1',
  statements: {
    create: `INSERT INTO jobs(subscription_id,app_id,job_id,lane_key,executor_id,state,task_digest,requested_units,last_event_id)
      VALUES(?,?,?,?,?,'CREATED',?,?,?) ON CONFLICT(subscription_id,app_id,job_id) DO NOTHING`,
    start:
      "UPDATE jobs SET state='STARTED',started_at_ms=?,last_event_id=?" +
      target +
      " AND state='CREATED'",
    complete:
      "UPDATE jobs SET state='COMPLETED',finished_at_ms=?,result_digest=?,consumed_units=?,last_event_id=?" +
      target +
      " AND state='STARTED'",
    fail:
      "UPDATE jobs SET state='FAILED',finished_at_ms=?,error_code=?,last_event_id=?" +
      target +
      " AND state='STARTED'",
  },
  handler(e, { business, subscriptionId }) {
    const p = z
      .record(z.string(), z.string())
      .parse(parseExactJson(Buffer.from(e.payload.slice(2), 'hex'), 8192))
    const key = [subscriptionId, e.appId, p.jobId!, laneKey(e), p.executorId!]
    const id = Buffer.from(e.eventId.slice(2), 'hex')
    let changes
    switch (e.eventType) {
      case 1:
        if (
          !business.run('create', ...key, p.taskDigest!, p.requestedUnits!, id)
        )
          throw new ApplyFailure(
            'TRANSIENT_HANDLER_ERROR',
            'JOB_ALREADY_EXISTS',
          )
        return
      case 2:
        changes = business.run('start', p.startedAtMs!, id, ...key)
        break
      case 3:
        changes = business.run(
          'complete',
          p.finishedAtMs!,
          p.resultDigest!,
          p.consumedUnits!,
          id,
          ...key,
        )
        break
      case 4:
        changes = business.run(
          'fail',
          p.finishedAtMs!,
          p.errorCode!,
          id,
          ...key,
        )
        break
      default:
        throw new ApplyFailure(
          'TRANSIENT_HANDLER_ERROR',
          'UNSUPPORTED_JOB_EVENT',
        )
    }
    if (changes !== 1)
      throw new ApplyFailure(
        'TRANSIENT_HANDLER_ERROR',
        'INVALID_JOB_TRANSITION',
      )
  },
}
