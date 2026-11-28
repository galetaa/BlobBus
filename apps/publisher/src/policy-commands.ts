import { readSenderBudget, moneyAvailable } from './sender-limits.js'
import { createHash } from 'node:crypto'
import type { PoolClient, QueryResultRow } from 'pg'
import { z } from 'zod'
import { inTransaction } from '@blobbus/db/transaction'
import { admissionPolicy } from './policy.js'
import {
  policyOperation,
  policyRequests,
  policyView,
  type PolicyAction,
} from '@blobbus/config/policy-view'
import { IntakeError, type AdmissionStore } from './admission.js'

type Request = z.infer<(typeof policyRequests)[PolicyAction]>
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sorted(v)]),
    )
  return value
}
export function storedView(store: AdmissionStore, r: QueryResultRow) {
  const config = admissionPolicy(store.manifest, r.document)
  if (config.digest !== r.config_digest.toString('hex'))
    throw new Error('POLICY_DIGEST_MISMATCH')
  return policyView.parse({
    appId: store.manifest.appId,
    version: r.version,
    baseVersion: r.base_version,
    configDigest: config.digest,
    document: config.policy,
    revision: String(r.revision),
    state: r.state,
    activatedBy: r.activated_by,
    ...(r.activated_at ? { activatedAt: r.activated_at.toISOString() } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.validation_report ? { validationReport: r.validation_report } : {}),
  })
}
export async function policyDetail(
  store: AdmissionStore,
  version: number,
  db: Pick<PoolClient, 'query'> = store.pool,
) {
  const {
    rows: [v],
  } = await db.query(
    'SELECT * FROM publisher.policy_views WHERE context_id=$1 AND version=$2',
    [store.contextId, version],
  )
  if (!v) throw new IntakeError(404, 'POLICY_NOT_FOUND')
  return storedView(store, v)
}
function toOperation(r: QueryResultRow) {
  return policyOperation.parse({
    operationId: r.id,
    statusUrl: '/v1/control/operations/' + r.id,
    status: r.state,
    action: r.action,
    actorId: r.actor_id,
    version: r.version,
    submittedAt: r.submitted_at.toISOString(),
    finishedAt: r.finished_at?.toISOString(),
    revision: r.result?.revision,
    error: r.error_code ?? undefined,
  })
}
export async function policyOperationById(
  store: AdmissionStore,
  actor: string,
  id: string,
) {
  const {
    rows: [r],
  } = await store.pool.query(
    'SELECT * FROM publisher.policy_commands WHERE context_id=$1 AND actor_id=$2 AND id=$3',
    [store.contextId, actor, id],
  )
  if (!r) throw new IntakeError(404, 'OPERATION_NOT_FOUND')
  return toOperation(r)
}
async function lock(store: AdmissionStore, c: PoolClient) {
  const r = await c.query(
    'SELECT 1 FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
    [store.contextId],
  )
  if (!r.rowCount) throw new Error('CONTEXT_MISMATCH')
}
async function check(
  store: AdmissionStore,
  c: PoolClient,
  action: PolicyAction,
  version: number,
  body: Request,
) {
  const current = await store.activePolicy(c)
  if (current.activatedAt === undefined)
    throw new IntakeError(503, 'POLICY_PROVISION_REQUIRED')
  const source = await policyDetail(
    store,
    'baseVersion' in body ? body.baseVersion : version,
    c,
  )
  if (action === 'create' && source.state === 'DRAFT')
    throw new IntakeError(409, 'POLICY_NOT_VALIDATED')
  if ((action === 'edit' || action === 'validate') && source.state !== 'DRAFT')
    throw new IntakeError(409, 'POLICY_IMMUTABLE')
  if (action === 'activate' && source.state !== 'VALIDATED')
    throw new IntakeError(409, 'POLICY_IMMUTABLE')
  if (
    source.revision !== body.expectedRevision ||
    ('expectedActiveVersion' in body &&
      current.policy.version !== body.expectedActiveVersion)
  )
    throw new IntakeError(409, 'REVISION_CONFLICT', false, {
      currentRevision: source.revision,
      activeVersion: String(current.policy.version),
    })
  const budget = await readSenderBudget(
    c,
    store.contextId,
    store.manifest.appId,
  )
  if ('changes' in body && body.changes.money && !budget)
    throw new IntakeError(422, 'SENDER_POLICY_UNAVAILABLE')
  const merged =
    'changes' in body
      ? {
          ...source.document,
          ...(budget && !source.document.money
            ? { money: budget.deployment }
            : {}),
          ...body.changes,
          version,
        }
      : source.document
  const candidate = admissionPolicy(store.manifest, merged)
  const producers = new Set(store.manifest.lanes.map((l) => String(l.producer)))
  if (
    Object.keys(candidate.policy.scheduler?.weights ?? {}).some(
      (p) => !producers.has(p),
    )
  )
    throw new IntakeError(422, 'POLICY_INVALID')
  return { source, candidate, current, budget }
}
async function apply(store: AdmissionStore, c: PoolClient, r: QueryResultRow) {
  const action = r.action as PolicyAction
  const body = policyRequests[action].parse(r.body)
  const { source, candidate, current, budget } = await check(
    store,
    c,
    action,
    r.version,
    body,
  )
  const digest = Buffer.from(candidate.digest, 'hex'),
    doc = JSON.stringify(candidate.policy)
  const rev = String(BigInt(source.revision) + 1n)
  const ctx = store.contextId
  if (action === 'create' || action === 'edit') {
    const revision = action === 'create' ? '1' : rev
    await c.query(
      `INSERT INTO publisher.policy_draft_revisions(context_id,version,revision,base_version,config_digest,document,command_id,actor_id,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        ctx,
        r.version,
        revision,
        action === 'create' ? source.version : source.baseVersion,
        digest,
        doc,
        r.id,
        r.actor_id,
        body.reason,
      ],
    )
    return revision
  }
  if (action === 'validate') {
    const {
      rows: [counts],
    } = await c.query(
      `SELECT global_count,
      (SELECT count(*)::integer FROM publisher.producer_counters WHERE context_id=$1 AND queued_count>$2) AS over_cap
      FROM publisher.admission_counters WHERE context_id=$1`,
      [ctx, candidate.policy.producerCap],
    )
    const changedFields = Object.keys(candidate.policy).filter(
      (k) =>
        k !== 'version' &&
        k !== 'money' &&
        JSON.stringify(sorted(Reflect.get(candidate.policy, k))) !==
          JSON.stringify(sorted(Reflect.get(current.policy, k))),
    )
    const limits = candidate.policy.money ?? budget?.deployment
    if (budget && limits)
      for (const field of Object.keys(limits) as (keyof typeof limits)[]) {
        if (limits[field] !== budget.limits[field])
          changedFields.push('money.' + field)
      }
    const window =
      'simulationWindow' in body ? body.simulationWindow : undefined
    const selected = window
      ? (
          await c.query(
            `SELECT count(*)::integer AS n FROM publisher.queue_items
      WHERE context_id=$1 AND state <> 'SETTLED' AND accepted_at >= $2 AND accepted_at < $3`,
            [ctx, window.from, window.to],
          )
        ).rows[0].n
      : counts.global_count
    const preview = {
      ...(budget && limits
        ? {
            budget: {
              limits,
              payer: budget.payer,
              ledgerRevision: budget.ledgerRevision,
              ...moneyAvailable(
                limits,
                budget.reservedWei,
                budget.finalizedWei,
              ),
            },
          }
        : {}),
      backlogEvents: counts.global_count,
      selectedEvents: selected,
      ...(window ? { simulationWindow: window } : {}),
      producersAboveCap: counts.over_cap,
      globalCapExceeded: counts.global_count > candidate.policy.globalCap,
      changedFields,
      source: 'QUEUE_SNAPSHOT',
    }
    await c.query(
      `INSERT INTO publisher.policy_versions(context_id,version,base_version,config_digest,document,validated_revision,validated_by,validation_report,validation_command_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        ctx,
        r.version,
        source.baseVersion,
        digest,
        doc,
        rev,
        r.actor_id,
        preview,
        r.id,
      ],
    )
  } else {
    await c.query(
      `INSERT INTO publisher.policy_activations(context_id,version,config_digest,previous_version,actor_id,reason,activation_command_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        ctx,
        r.version,
        digest,
        current.policy.version,
        r.actor_id,
        body.reason,
        r.id,
      ],
    )
  }
  return rev
}
async function finishPending(store: AdmissionStore, c: PoolClient) {
  const {
    rows: [r],
  } = await c.query(
    "SELECT * FROM publisher.policy_commands WHERE context_id=$1 AND state='PENDING' FOR UPDATE",
    [store.contextId],
  )
  if (!r) return
  try {
    const revision = await apply(store, c, r)
    await c.query(
      "UPDATE publisher.policy_commands SET state='SUCCEEDED',result=$2,finished_at=clock_timestamp() WHERE id=$1",
      [r.id, { revision }],
    )
  } catch (e) {
    if (!(e instanceof IntakeError) || e.status >= 500) throw e
    await c.query(
      "UPDATE publisher.policy_commands SET state='FAILED',error_code=$2,finished_at=clock_timestamp() WHERE id=$1",
      [r.id, e.code],
    )
  }
}
export async function processPolicyCommands(store: AdmissionStore) {
  const pending = await store.pool.query(
    "SELECT 1 FROM publisher.policy_commands WHERE context_id=$1 AND state='PENDING'",
    [store.contextId],
  )
  if (pending.rowCount)
    await inTransaction(store.pool, async (c) => {
      await lock(store, c)
      await finishPending(store, c)
    })
}
export async function submitPolicy(
  store: AdmissionStore,
  actor: string,
  action: PolicyAction,
  target: number | undefined,
  key: string,
  input: unknown,
  requestId: string,
) {
  const parsed = policyRequests[action].safeParse(input)
  if (!parsed.success) throw new IntakeError(400, 'INVALID_REQUEST')
  const body = parsed.data
  if (body.appId !== store.manifest.appId)
    throw new IntakeError(403, 'SCOPE_DENIED')
  const digest = createHash('sha256')
    .update(JSON.stringify(sorted([target ?? null, body])))
    .digest()
  return inTransaction(store.pool, async (c) => {
    await lock(store, c)
    const {
      rows: [prior],
    } = await c.query(
      'SELECT * FROM publisher.policy_commands WHERE actor_id=$1 AND action=$2 AND command_key=$3',
      [actor, action, key],
    )
    if (prior) {
      if (
        prior.context_id !== store.contextId ||
        !digest.equals(prior.request_digest)
      )
        throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
      return toOperation(prior)
    }
    // One admitted operation per context. Drain its committed selection before
    // checking the next revision so concurrent edits get a meaningful 409.
    await finishPending(store, c)
    const version =
      target ??
      (
        await c.query(
          `SELECT 1 + greatest(
      (SELECT max(version) FROM publisher.policy_versions WHERE context_id=$1),
      (SELECT max(version) FROM publisher.policy_draft_revisions WHERE context_id=$1)) AS version`,
          [store.contextId],
        )
      ).rows[0].version
    await check(store, c, action, version, body)
    const {
      rows: [r],
    } = await c.query(
      `INSERT INTO publisher.policy_commands(context_id,actor_id,action,command_key,request_digest,request_id,version,body)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        store.contextId,
        actor,
        action,
        key,
        digest,
        requestId,
        version,
        JSON.stringify(body),
      ],
    )
    return toOperation(r)
  })
}
