import { annotateTrace } from '@blobbus/observability/tracing'
import { bytes32 } from '@blobbus/protocol'
import { PublisherClient, SubmissionFailure, retryDelay } from '@blobbus/sdk'
import { transaction } from './database.js'
import { ProducerStore } from './store.js'

export async function dispatchNext(
  store: ProducerStore,
  client: PublisherClient,
  signal?: AbortSignal,
) {
  const db = store.db
  if (db.isTransaction) throw new Error('Dispatch requires committed outbox')
  const row = db
    .prepare(
      `SELECT event_id,previous_event_id,sequence,attempts FROM outbox o WHERE state='READY_TO_SEND'
    AND (retry_at IS NULL OR retry_at<=?) AND NOT EXISTS (
      SELECT 1 FROM outbox prior WHERE prior.lane_id=o.lane_id AND prior.sequence_sort<o.sequence_sort
      AND prior.state NOT IN ('ADMITTED','CONFIRMED'))
    ORDER BY o.rowid LIMIT 1`,
    )
    .get(new Date().toISOString())
  if (!row) return null
  if (
    !(row.event_id instanceof Uint8Array) ||
    !(row.previous_event_id instanceof Uint8Array) ||
    typeof row.attempts !== 'number'
  )
    throw new Error('Corrupt outbox')
  const id = row.event_id,
    previous = row.previous_event_id,
    attempts = row.attempts
  const digest = bytes32('0x' + Buffer.from(id).toString('hex'))
  const envelope = store.signedEnvelope(digest)
  annotateTrace({ event_id: digest, app_id: store.manifest.appId })
  let receipt: Awaited<ReturnType<PublisherClient['submit']>> | undefined
  let failure: SubmissionFailure | undefined
  try {
    receipt = await client.submit(envelope, signal)
  } catch (error) {
    if (!(error instanceof SubmissionFailure)) throw error
    failure = error
  }
  const at = new Date()
  transaction(db, () => {
    db.prepare(
      'INSERT INTO outbox_attempts(event_id,attempted_at,outcome) VALUES(?,?,?)',
    ).run(id, at.toISOString(), receipt?.result ?? failure!.code)
    if (receipt) {
      db.prepare(
        "UPDATE outbox SET state='ADMITTED',publisher_receipt=?,retry_at=NULL,attempts=attempts+1 WHERE event_id=? AND state='READY_TO_SEND'",
      ).run(JSON.stringify(receipt), id)
    } else if (failure) {
      const next = failure.retryable
        ? new Date(
            at.valueOf() + retryDelay(attempts, failure.retryAfterMs),
          ).toISOString()
        : null
      const change = db
        .prepare(
          "UPDATE outbox SET state=?,retry_at=?,attempts=attempts+1 WHERE event_id=? AND state='READY_TO_SEND' AND attempts=?",
        )
        .run(
          failure.retryable ? 'READY_TO_SEND' : 'ATTENTION_REQUIRED',
          next,
          id,
          attempts,
        )
      if (
        change.changes === 1 &&
        failure.code === 'PREDECESSOR_UNKNOWN' &&
        row.sequence !== '1'
      ) {
        db.prepare(
          "UPDATE outbox SET state='READY_TO_SEND',retry_at=NULL WHERE event_id=? AND state='ADMITTED'",
        ).run(previous)
      }
    }
  })
  return { eventId: digest, outcome: receipt?.result ?? failure!.code }
}
