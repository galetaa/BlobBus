import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import { formatApiKey } from '@blobbus/config/api-key'
import { fields, reason, revision } from '@blobbus/config/job-drafts'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'
import { ownerPage } from './owner-page.js'

const epoch = z.strictObject({
  producer: fields.shape.producer,
  producerEpoch: fields.shape.producerEpoch,
})
const action = z.enum([
  'events:publish',
  'events:read',
  'payload:read',
  'checkpoints:publish',
  'config:read',
])
const serviceClass = z.union([z.literal(1), z.literal(2), z.literal(3)])
const unique = <T extends z.ZodType>(item: T) =>
  z
    .array(item)
    .min(1)
    .max(100)
    .refine((a) => new Set(a.map((v) => JSON.stringify(v))).size === a.length)
const label = z
  .string()
  .min(1)
  .refine(
    (s) =>
      [...s].length <= 120 &&
      !s.includes('\0') &&
      Buffer.from(s).toString() === s,
  )
const create = z.strictObject({
  label,
  ownerId: z.uuid(),
  scopes: unique(action),
  appIds: unique(fields.shape.appId),
  producerEpochs: unique(epoch),
  serviceClasses: unique(serviceClass),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  reason,
})
const revoke = z.strictObject({ expectedRevision: revision, reason })
const date = z.coerce.date().transform((v) => v.toISOString())
const view = z
  .object({
    keyId: z.uuid(),
    label,
    ownerId: z.uuid(),
    scopes: z.array(z.string()),
    appIds: z.array(fields.shape.appId),
    producerEpochs: z.array(epoch),
    serviceClasses: z.array(serviceClass),
    createdAt: date,
    expiresAt: date.nullable(),
    revokedAt: date.nullable(),
    lastUsedAt: date.nullable(),
    revision,
  })
  .transform(({ revokedAt, lastUsedAt, ...v }) => ({
    ...v,
    ...(revokedAt ? { revokedAt } : {}),
    ...(lastUsedAt ? { lastUsedAt } : {}),
  }))
const visibility = `k."appIds"<@$2::text[] AND EXISTS(SELECT 1 FROM control.users u WHERE u.id=k."ownerId" AND
  ARRAY(SELECT '0x'||encode(a,'hex') FROM unnest(u.app_ids) a)<@$2::text[])`
const binary = (s: string) => Buffer.from(s.slice(2), 'hex')
export class OwnerKeys {
  constructor(
    readonly auth: DashboardAuth,
    private readonly sign: (value: string) => Buffer,
    private readonly profile: 'local-demo' | 'prod-like',
  ) {}
  list(token: string | undefined, input: unknown) {
    return ownerPage(
      this.auth,
      this.sign,
      'api-keys',
      `INSERT INTO control.user_snapshot_rows SELECT $1,row_number() OVER(ORDER BY v."createdAt",v."keyId"),to_jsonb(v)
      FROM (SELECT k.* FROM control.api_key_metadata k WHERE ${visibility} ORDER BY k."createdAt",k."keyId" LIMIT 100001) v`,
      (row) => view.parse(row),
      token,
      input,
    )
  }
  private async target(db: PoolClient, id: string, apps: string[]) {
    const result = await db.query(
      'SELECT k.* FROM control.api_key_metadata k WHERE k."keyId"=$1 AND ' +
        visibility,
      [id, apps],
    )
    if (!result.rowCount) throw new AuthError(404, 'KEY_NOT_FOUND')
    return view.parse(result.rows[0])
  }
  private async issue(
    db: PoolClient,
    request: z.infer<typeof create>,
    allowed: string[],
  ) {
    if (request.appIds.some((id) => !allowed.includes(id)))
      throw new AuthError(403, 'SCOPE_DENIED')
    const manifest = this.auth.manifest
    const lanes = manifest.lanes.filter((l) =>
      request.producerEpochs.some(
        (p) => l.producer === p.producer && l.producerEpoch === p.producerEpoch,
      ),
    )
    if (
      request.appIds.some((id) => id !== manifest.appId) ||
      request.producerEpochs.some((p) =>
        request.serviceClasses.some(
          (s) =>
            !lanes.some(
              (l) =>
                l.producer === p.producer &&
                l.producerEpoch === p.producerEpoch &&
                l.serviceClasses.includes(s),
            ),
        ),
      )
    )
      throw new AuthError(422, 'MANIFEST_LANE_NOT_ALLOWED')
    const owner = await db.query(
      'SELECT status FROM control.users WHERE id=$1 AND app_ids<@$2::control.bb_bytes32[] FOR SHARE',
      [request.ownerId, allowed.map(binary)],
    )
    if (!owner.rowCount) throw new AuthError(404, 'USER_NOT_FOUND')
    if (owner.rows[0].status !== 'ACTIVE')
      throw new AuthError(409, 'OWNER_INACTIVE')
    const id = randomUUID(),
      secret = randomBytes(32)
    const inserted = await db.query(
      `INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,expires_at,profile,scope_service_classes)
      SELECT $1,$2,$3,$4,$5,$6,$7 WHERE ($5::timestamptz IS NULL AND $6='local-demo') OR
      ($5>transaction_timestamp() AND ($6='local-demo' OR $5<=transaction_timestamp()+interval '90 days'))`,
      [
        id,
        createHash('sha256').update(secret).digest(),
        request.ownerId,
        request.label,
        request.expiresAt ?? null,
        this.profile,
        request.serviceClasses.slice().sort(),
      ],
    )
    if (!inserted.rowCount) throw new AuthError(422, 'INVALID_EXPIRY')
    const principal = request.scopes.filter((v) => v !== 'checkpoints:publish')
    for (const p of request.producerEpochs) {
      await db.query(
        `INSERT INTO control.principal_grants SELECT $1,$2,s,$3,$4,k FROM unnest($5::text[]) s CROSS JOIN unnest($6::smallint[]) k`,
        [
          id,
          binary(manifest.appId),
          binary(p.producer),
          p.producerEpoch,
          principal,
          request.serviceClasses,
        ],
      )
    }
    if (request.scopes.includes('checkpoints:publish')) {
      for (const l of lanes)
        await db.query(
          'INSERT INTO control.checkpoint_grants VALUES($1,$2,$3,$4,$5)',
          [
            id,
            binary(manifest.appId),
            binary(l.producer),
            l.producerEpoch,
            binary(l.streamId),
          ],
        )
    }
    return { id, apiKey: formatApiKey(id, secret) }
  }
  async mutate(
    token: string | undefined,
    csrf: string,
    targetId: string | null,
    key: string,
    input: unknown,
  ) {
    z.uuid().parse(key)
    const data = targetId === null ? create.parse(input) : revoke.parse(input)
    const digest = this.sign(JSON.stringify(['api-keys', targetId, data]))
    return this.auth.asOwner(token, csrf, async (db, owner) => {
      if (
        (
          await db.query(
            'SELECT 1 FROM control.user_operations WHERE actor_id=$1 AND idempotency_key=$2',
            [owner.userId, key],
          )
        ).rowCount
      )
        throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
      const prior = (
        await db.query(
          'SELECT id,key_id,request_digest FROM control.key_operations WHERE actor_id=$1 AND idempotency_key=$2',
          [owner.userId, key],
        )
      ).rows[0]
      if (prior) {
        const current = await this.target(db, prior.key_id, owner.appIds)
        if (!timingSafeEqual(prior.request_digest, digest))
          throw new AuthError(409, 'IDEMPOTENCY_KEY_MISMATCH')
        return {
          status: 200,
          body: {
            key: current,
            operationId: String(prior.id),
            ...(targetId === null ? { secretUnavailable: true } : {}),
          },
        }
      }
      let id: string, apiKey: string | undefined
      if ('ownerId' in data) {
        if (data.scopes.some((scope) => !owner.scopes.includes(scope)))
          throw new AuthError(403, 'SCOPE_DENIED')
        const issued = await this.issue(db, data, owner.appIds)
        id = issued.id
        apiKey = issued.apiKey
      } else {
        id = z.uuid().parse(targetId)
        const current = await this.target(db, id, owner.appIds)
        if (current.revision !== data.expectedRevision)
          throw new AuthError(409, 'REVISION_CONFLICT')
        if (
          !current.revokedAt &&
          !(
            await db.query(
              'UPDATE control.api_keys SET revoked_at=transaction_timestamp(),revision=revision+1 WHERE key_id=$1 AND revision=$2 AND revoked_at IS NULL',
              [id, data.expectedRevision],
            )
          ).rowCount
        )
          throw new AuthError(409, 'REVISION_CONFLICT')
      }
      const metadata = await this.target(db, id, owner.appIds)
      const result = await db.query(
        'INSERT INTO control.key_operations(actor_id,key_id,action,idempotency_key,request_digest,reason,result_revision) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [
          owner.userId,
          id,
          targetId === null ? 'CREATE' : 'REVOKE',
          key,
          digest,
          data.reason,
          metadata.revision,
        ],
      )
      return {
        status: apiKey ? 201 : 200,
        body: {
          key: metadata,
          operationId: String(result.rows[0].id),
          ...(apiKey ? { apiKey } : {}),
        },
      }
    })
  }
}
