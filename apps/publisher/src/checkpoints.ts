import type { FastifyInstance } from 'fastify'
import { bytes32 } from '@blobbus/protocol'
import { signedCheckpoint, verifyCheckpoint } from '@blobbus/config/checkpoint'
import { dbBytes, inTransaction } from '@blobbus/db/transaction'
import { AdmissionStore, IntakeError } from './admission.js'
import { ApiKeyAuth } from './auth.js'

export function checkpointRoutes(
  app: FastifyInstance,
  store: AdmissionStore,
  auth: ApiKeyAuth,
  rate: (key: string) => void,
) {
  app.post('/v1/checkpoints', async (req, reply) => {
    let cp
    try {
      cp = signedCheckpoint.parse(req.body)
    } catch {
      throw new IntakeError(400, 'INVALID_REQUEST')
    }
    const key = await auth.check(
      req.headers.authorization,
      cp.appId,
      cp,
      'checkpoints:publish',
    )
    rate(key)
    let id
    try {
      id = await verifyCheckpoint(cp, store.manifest)
    } catch (err) {
      if (!(err instanceof Error)) throw err
      switch (err.message) {
        case 'INVALID_CHECKPOINT_BOUND':
          throw new IntakeError(400, 'INVALID_REQUEST')
        case 'EXPECTED_CHECKPOINT_ID_MISMATCH':
          throw new IntakeError(409, err.message)
        case 'UNAUTHORIZED_PRODUCER':
          throw new IntakeError(403, 'PRODUCER_NOT_ALLOWED')
        case 'INVALID_SIGNATURE':
        case 'DOMAIN_MISMATCH':
          throw new IntakeError(422, err.message)
        default:
          throw err
      }
    }
    const idem = req.headers['idempotency-key']
    if (idem !== undefined && idem !== id)
      throw new IntakeError(409, 'IDEMPOTENCY_KEY_MISMATCH')
    const ctx = store.contextId,
      digest = dbBytes(id),
      policy = store.config.policy
    const receipt = await inTransaction(store.pool, async (c) => {
      const state = (
        await c.query(
          `SELECT a.config_digest,a.paused,a.policy_version,x.chain_id,x.app_id,x.registry
        FROM publisher.admission_counters a JOIN publisher.contexts x ON x.id=a.context_id WHERE a.context_id=$1 FOR UPDATE OF a`,
          [ctx],
        )
      ).rows[0]
      if (
        !state ||
        state.config_digest.toString('hex') !== store.config.digest ||
        state.policy_version !== policy.version ||
        state.chain_id !== cp.chainId ||
        !state.app_id.equals(dbBytes(cp.appId)) ||
        !state.registry.equals(dbBytes(cp.registry))
      )
        throw new IntakeError(503, 'DEPENDENCY_UNAVAILABLE', true)
      const previous = (
        await c.query(
          'SELECT id FROM publisher.checkpoint_relay_jobs WHERE context_id=$1 AND checkpoint_id=$2',
          [ctx, digest],
        )
      ).rows[0]
      if (previous)
        return { result: 'DUPLICATE', relayOperationId: previous.id }
      if (state.paused) throw new IntakeError(503, 'INTAKE_PAUSED', true)
      const backlog = (
        await c.query(
          `SELECT count(*) AS total,count(*) FILTER(WHERE j.producer=$2) AS producer
        FROM publisher.checkpoint_relay_jobs j WHERE context_id=$1 AND NOT EXISTS
        (SELECT 1 FROM publisher.nonce_families f WHERE f.checkpoint_operation_id=j.id AND f.resolution IN ('FINAL_SUCCESS','FINAL_REVERT'))`,
          [ctx, dbBytes(cp.producer)],
        )
      ).rows[0]
      if (Number(backlog.total) >= policy.globalCap)
        throw new IntakeError(503, 'GLOBAL_BACKLOG_FULL', true)
      if (Number(backlog.producer) >= policy.producerCap)
        throw new IntakeError(429, 'PRODUCER_BACKLOG_FULL', true)
      const job = (
        await c.query(
          'INSERT INTO publisher.checkpoint_relay_jobs(context_id,checkpoint_id,producer,statement) VALUES($1,$2,$3,$4) RETURNING id',
          [
            ctx,
            digest,
            dbBytes(cp.producer),
            JSON.stringify({ ...cp, expectedCheckpointId: id }),
          ],
        )
      ).rows[0]
      return { result: 'ACCEPTED', relayOperationId: job.id }
    })
    const statusUrl = '/v1/checkpoints/' + id
    return reply
      .code(receipt.result === 'ACCEPTED' ? 202 : 200)
      .header('Location', statusUrl)
      .send({ checkpointId: id, ...receipt, statusUrl, requestId: req.id })
  })
  app.get<{ Params: { id: string } }>('/v1/checkpoints/:id', async (req) => {
    let id
    try {
      id = bytes32(req.params.id)
    } catch {
      throw new IntakeError(400, 'INVALID_REQUEST')
    }
    await auth.check(req.headers.authorization, store.manifest.appId)
    const job = (
      await store.pool.query(
        `SELECT j.id,j.statement,j.accepted_at,f.resolution FROM publisher.checkpoint_relay_jobs j LEFT JOIN publisher.nonce_families f
      ON f.checkpoint_operation_id=j.id AND f.resolution<>'CANCELLED' WHERE j.context_id=$1 AND j.checkpoint_id=$2`,
        [store.contextId, dbBytes(id)],
      )
    ).rows[0]
    if (!job) throw new IntakeError(404, 'NOT_FOUND')
    try {
      await auth.check(
        req.headers.authorization,
        store.manifest.appId,
        signedCheckpoint.parse(job.statement),
        'checkpoints:publish',
      )
    } catch (e) {
      if (e instanceof IntakeError && e.status === 403)
        throw new IntakeError(404, 'NOT_FOUND')
      throw e
    }
    return {
      checkpointId: id,
      relayOperationId: job.id,
      acceptedAt: job.accepted_at.toISOString(),
      relayState: job.resolution ?? 'QUEUED',
      requestId: req.id,
    }
  })
}
