import type { JobActor } from '@blobbus/config/job-drafts'
export {
  actorSchema,
  fields,
  patch,
  confirm,
  reason,
  revision,
  draftView,
  type JobActor,
  type DraftFields,
  type DraftView,
} from '@blobbus/config/job-drafts'
export class DraftError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, string> = {},
  ) {
    super(code)
  }
}
export function requireScope(
  actor: JobActor,
  appId: string,
  scope: 'jobs:read' | 'jobs:write' | 'jobs:publish',
) {
  if (
    !actor.appIds.includes(appId) ||
    !actor.scopes.includes(scope) ||
    (scope !== 'jobs:read' && !['owner', 'operator'].includes(actor.role))
  )
    throw new DraftError(403, 'SCOPE_DENIED')
}
export const draftColumns = `draft_id draftId,'0x'||lower(hex(app_id)) appId,'0x'||lower(hex(producer)) producer,producer_epoch producerEpoch,
  '0x'||lower(hex(stream_id)) streamId,job_id jobId,title,executor_id executorId,'0x'||lower(hex(task_digest)) taskDigest,requested_units requestedUnits,
  service_class serviceClass,state,cast(revision AS TEXT) revision,created_by createdBy,updated_by updatedBy,created_at createdAt,updated_at updatedAt,
  CASE WHEN published_event_id IS NOT NULL THEN '0x'||lower(hex(published_event_id)) END publishedEventId,published_at publishedAt`
export const binary = (hex: string) => Buffer.from(hex.slice(2), 'hex')
