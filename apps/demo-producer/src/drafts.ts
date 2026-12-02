import { type DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { admissionSummary } from '@blobbus/config/publication'
import { parseExactJson } from '@blobbus/config'
import { z } from 'zod'
import { transaction } from './database.js'
import type { ProducerStore } from './store.js'
import {
  binary,
  requireScope,
  fields,
  patch,
  confirm,
  DraftError,
  draftColumns,
  draftView,
  type JobActor,
  type DraftFields,
  type DraftView,
} from './draft-types.js'
type Action = 'CREATE' | 'UPDATE' | 'DELETE' | 'PUBLISH'
const status = { CREATE: 201, UPDATE: 200, DELETE: 200, PUBLISH: 202 }
const scope = (action: Action) =>
  action === 'PUBLISH' ? 'jobs:publish' : 'jobs:write'
const sha = (data: string) => createHash('sha256').update(data).digest('hex')
const receiptSchema = z.object({
  operation_id: z.uuid(),
  actor_id: z.uuid(),
  draft_id: z.uuid(),
  app_id: z.instanceof(Uint8Array),
  action: z.enum(['CREATE', 'UPDATE', 'DELETE', 'PUBLISH']),
  request_hash: z.string(),
  revision: z.number(),
  original_http_status: z.number(),
  outcome: z.literal('SUCCEEDED'),
  initial_outbox_state: z.literal('PENDING_SIGNATURE').nullable(),
  event_id: z.instanceof(Uint8Array).nullable(),
})
type Receipt = z.infer<typeof receiptSchema>
export class DraftCatalog {
  readonly db: DatabaseSync
  constructor(readonly producer: ProducerStore, private readonly jobProducer?: string) {
    this.db = producer.db
  }
  private row(actor: JobActor, id: string) {
    const r = this.db
      .prepare('SELECT ' + draftColumns + ' FROM job_drafts WHERE draft_id=?')
      .get(id)
    if (
      !r ||
      !actor.appIds.includes(String(r.appId)) ||
      r.appId !== this.producer.manifest.appId
    )
      throw new DraftError(404, 'DRAFT_NOT_FOUND')
    return draftView.parse(r)
  }
  get(actor: JobActor, id: string) {
    const draft = this.row(actor, z.uuid().parse(id).toLowerCase())
    requireScope(actor, draft.appId, 'jobs:read')
    return {
      draft,
      ...(draft.publishedEventId
        ? {
            publicationStatus: this.outbox(
              binary(draft.publishedEventId),
              true,
            ),
          }
        : {}),
    }
  }
  private outbox(event: Uint8Array, includeReceipt = false) {
    const row = this.db
      .prepare('SELECT state,publisher_receipt FROM outbox WHERE event_id=?')
      .get(event)
    if (!row) throw new Error('PUBLISHED_EVENT_MISSING')
    const result = { outboxState: String(row.state) }
    if (!includeReceipt || row.publisher_receipt === null) return result
    const receipt = admissionSummary
      .extend({ eventId: fields.shape.appId })
      .parse(parseExactJson(Buffer.from(String(row.publisher_receipt)), 8192))
    if (!binary(receipt.eventId).equals(Buffer.from(event)))
      throw new Error('PUBLISHER_RECEIPT_MISMATCH')
    return { ...result, admission: admissionSummary.parse(receipt) }
  }
  private validate(f: DraftFields) {
    const manifest = this.producer.manifest
    if (
      f.appId !== manifest.appId ||
      (this.jobProducer !== undefined && f.producer !== this.jobProducer) ||
      !manifest.authorizesLane(
        f.producer,
        f.producerEpoch,
        f.streamId,
        f.serviceClass,
      )
    )
      throw new DraftError(422, 'MANIFEST_LANE_NOT_ALLOWED')
    if (BigInt(f.requestedUnits) > this.producer.limits.requestedUnitsLimit)
      throw new DraftError(422, 'INVALID_DRAFT')
  }
  private reserve(id: string, f: DraftFields) {
    const r = this.db
      .prepare(
        'INSERT INTO job_identity_reservations(app_id,job_id,draft_id) VALUES(?,?,?) ON CONFLICT(app_id,job_id) DO NOTHING',
      )
      .run(binary(f.appId), f.jobId, id)
    if (!r.changes) throw new DraftError(409, 'JOB_ID_EXISTS')
  }
  private grant(actor: JobActor, f: DraftFields) {
    if (
      !actor.jobGrants.some(
        (g) =>
          g.appId === f.appId &&
          g.producer === f.producer &&
          g.producerEpoch === f.producerEpoch &&
          g.streamIds.includes(f.streamId) &&
          g.serviceClasses.includes(f.serviceClass),
      )
    )
      throw new DraftError(403, 'JOB_GRANT_DENIED')
  }
  private result(r: Receipt, replayed: boolean) {
    const meta = {
      operationId: r.operation_id,
      draftId: r.draft_id,
      revision: String(r.revision),
    }
    const missing = !this.db
      .prepare('SELECT 1 FROM job_drafts WHERE draft_id=?')
      .get(r.draft_id)
    return {
      status: r.original_http_status,
      body: {
        ...meta,
        ...(replayed ? { replayed: true } : {}),
        ...(r.action === 'DELETE'
          ? { deleted: true }
          : missing
            ? { resourceDeleted: true }
            : {}),
        ...(r.event_id
          ? {
              eventId: '0x' + Buffer.from(r.event_id).toString('hex'),
              outboxState: r.initial_outbox_state,
              currentOutboxState: this.outbox(r.event_id).outboxState,
            }
          : {}),
      },
    }
  }
  operation(actor: JobActor, id: string) {
    const raw = this.db
      .prepare(
        'SELECT * FROM job_command_receipts WHERE actor_id=? AND operation_id=?',
      )
      .get(actor.id, z.uuid().parse(id).toLowerCase())
    if (!raw) throw new DraftError(404, 'OPERATION_NOT_FOUND')
    const r = receiptSchema.parse(raw),
      app = '0x' + Buffer.from(r.app_id).toString('hex')
    requireScope(actor, app, scope(r.action))
    if (r.action === 'PUBLISH') this.grant(actor, this.row(actor, r.draft_id))
    return {
      outcome: r.outcome,
      originalHttpStatus: r.original_http_status,
      ...this.result(r, false).body,
    }
  }
  mutate(
    actor: JobActor,
    action: Action,
    draftId: string | null,
    key: string,
    input: unknown,
  ) {
    key = z.uuid().parse(key).toLowerCase()
    if (action !== 'CREATE') draftId = z.uuid().parse(draftId).toLowerCase()
    const validated =
      action === 'CREATE'
        ? fields.safeParse(input)
        : action === 'UPDATE'
          ? patch.safeParse(input)
          : confirm.safeParse(input)
    if (!validated.success) throw new DraftError(422, 'INVALID_DRAFT')
    const body = validated.data
    // Validated object schemas fix field order, including nested patch fields.
    const method = {
      CREATE: 'POST',
      UPDATE: 'PATCH',
      DELETE: 'DELETE',
      PUBLISH: 'POST',
    }[action]
    const path =
      '/v1/job-drafts' +
      (draftId === null ? '' : '/' + draftId) +
      (action === 'PUBLISH' ? '/publish' : '')
    const requestHash = sha(JSON.stringify([method, path, body]))
    return transaction(this.db, () => {
      const saved = this.db
        .prepare(
          'SELECT * FROM job_command_receipts WHERE actor_id=? AND idempotency_key=?',
        )
        .get(actor.id, key)
      if (saved) {
        const r = receiptSchema.parse(saved),
          app = '0x' + Buffer.from(r.app_id).toString('hex')
        requireScope(actor, app, scope(r.action))
        if (r.action === 'PUBLISH')
          this.grant(actor, this.row(actor, r.draft_id))
        if (r.request_hash !== requestHash)
          throw new DraftError(409, 'IDEMPOTENCY_KEY_MISMATCH')
        return this.result(r, true)
      }
      const id = draftId ?? randomUUID(),
        op = randomUUID(),
        now = new Date().toISOString()
      let rev = 1,
        eventId: string | null = null
      const appId = 'appId' in body ? body.appId : this.producer.manifest.appId
      if ('appId' in body) {
        requireScope(actor, appId, 'jobs:write')
        this.validate(body)
        const count = this.db
          .prepare(
            "SELECT count(*) n FROM job_drafts WHERE app_id=? AND state='DRAFT'",
          )
          .get(binary(appId))
        if (Number(count?.n) >= 10000)
          throw new DraftError(409, 'DRAFT_QUOTA_EXCEEDED')
        this.db
          .prepare(
            `INSERT INTO job_drafts(draft_id,app_id,producer,producer_epoch,stream_id,job_id,title,executor_id,task_digest,requested_units,service_class,state,revision,created_by,updated_by,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,'DRAFT',1,?,?,?,?)`,
          )
          .run(
            id,
            binary(appId),
            binary(body.producer),
            body.producerEpoch,
            binary(body.streamId),
            body.jobId,
            body.title,
            body.executorId,
            binary(body.taskDigest),
            body.requestedUnits,
            body.serviceClass,
            actor.id,
            actor.id,
            now,
            now,
          )
        this.reserve(id, body)
      } else {
        const row = this.row(actor, id)
        requireScope(actor, row.appId, scope(action))
        if (action === 'PUBLISH') this.grant(actor, row)
        if (row.state === 'PUBLISHED')
          throw new DraftError(
            409,
            'DRAFT_ALREADY_PUBLISHED',
            actor.scopes.includes('jobs:read') && row.publishedEventId
              ? { alreadyPublishedEventId: row.publishedEventId }
              : {},
          )
        if (row.revision !== body.expectedRevision)
          throw new DraftError(409, 'REVISION_CONFLICT', {
            currentRevision: row.revision,
          })
        rev = Number(row.revision)
        if (action === 'DELETE') {
          this.release(row)
          this.db.prepare('DELETE FROM job_drafts WHERE draft_id=?').run(id)
        } else {
          if (rev === 2147483647)
            throw new DraftError(409, 'REVISION_EXHAUSTED')
          rev++
          if ('changes' in body) {
            const next = fields
              .strip()
              .parse({ ...row, ...patch.parse(body).changes })
            this.validate(next)
            if (next.jobId !== row.jobId) {
              this.release(row)
              this.reserve(id, next)
            }
            this.db
              .prepare(
                `UPDATE job_drafts SET producer=?,producer_epoch=?,stream_id=?,job_id=?,title=?,executor_id=?,task_digest=?,requested_units=?,service_class=?,revision=?,updated_by=?,updated_at=? WHERE draft_id=?`,
              )
              .run(
                binary(next.producer),
                next.producerEpoch,
                binary(next.streamId),
                next.jobId,
                next.title,
                next.executorId,
                binary(next.taskDigest),
                next.requestedUnits,
                next.serviceClass,
                rev,
                actor.id,
                now,
                id,
              )
          } else {
            this.validate(row)
            try {
              eventId = this.producer.appendInTransaction(
                {
                  commandKey: op,
                  producer: row.producer,
                  producerEpoch: row.producerEpoch,
                  streamId: row.streamId,
                  serviceClass: row.serviceClass,
                  eventType: 1,
                  payload: {
                    jobId: row.jobId,
                    executorId: row.executorId,
                    taskDigest: row.taskDigest,
                    requestedUnits: row.requestedUnits,
                  },
                },
                () => BigInt(Date.parse(now)),
                id,
              )
            } catch (error) {
              if (
                error instanceof Error &&
                error.message === 'OUTBOX_QUOTA_EXCEEDED'
              )
                throw new DraftError(409, error.message)
              throw error
            }
            this.db
              .prepare(
                "UPDATE job_drafts SET state='PUBLISHED',published_event_id=?,published_at=?,revision=?,updated_by=?,updated_at=? WHERE draft_id=?",
              )
              .run(binary(eventId), now, rev, actor.id, now, id)
          }
        }
      }
      const persisted = this.db
        .prepare(
          'INSERT INTO job_command_receipts(operation_id,actor_id,app_id,draft_id,idempotency_key,request_hash,action,original_http_status,revision,event_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *',
        )
        .get(
          op,
          actor.id,
          binary(appId),
          id,
          key,
          requestHash,
          action,
          status[action],
          rev,
          eventId ? binary(eventId) : null,
          now,
        )
      this.db
        .prepare('INSERT INTO job_draft_audit VALUES(?,?,?,?,?,?)')
        .run(op, actor.id, id, action, requestHash, now)
      return this.result(receiptSchema.parse(persisted), false)
    })
  }
  private release(draft: DraftView) {
    const r = this.db
      .prepare(
        'DELETE FROM job_identity_reservations WHERE app_id=? AND job_id=? AND draft_id=?',
      )
      .run(binary(draft.appId), draft.jobId, draft.draftId)
    if (r.changes !== 1) throw new Error('JOB_RESERVATION_MISMATCH')
  }
}
