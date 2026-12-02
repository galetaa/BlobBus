import { createHash } from 'node:crypto'
import type { QueryResultRow } from 'pg'
import { inTransaction, dbHex } from '@blobbus/db/transaction'
import { replacementRequest, replacementOperation, nonceView } from '@blobbus/config/publisher-replacement'
import { IntakeError, type AdmissionStore } from './admission.js'
import { readSenderBudget } from './sender-limits.js'

function receipt(appId: string, row: QueryResultRow) {
  return replacementOperation.parse({
    appId, operationId: row.id, actorId: row.actor_id, action: 'replacement',
    sourceAttemptId: row.source_attempt_id, familyId: row.family_id, expectedRevision: row.expected_revision,
    planSha256: row.plan_sha256.toString('hex'), reason: row.reason, submittedAt: row.submitted_at.toISOString(),
    statusUrl: '/v1/control/replacements/' + row.id,
    ...(row.finished_at ? { finishedAt: row.finished_at.toISOString(), ...(row.error_code ? { status: 'FAILED', error: row.error_code } : { status: 'SUCCEEDED', result: row.result }) } : { status: 'PENDING' }),
  })
}
export async function readReplacement(store: AdmissionStore, actorId: string, inspect: boolean, id: string) {
  const { rows: [row] } = await store.pool.query('SELECT * FROM publisher.attempt_replacements WHERE context_id=$1 AND id=$2 AND (actor_id=$3 OR $4::boolean)', [store.contextId, id, actorId, inspect])
  if (!row) throw new IntakeError(404, 'OPERATION_NOT_FOUND')
  return receipt(store.manifest.appId, row)
}
export async function submitReplacement(store: AdmissionStore, actorId: string, attemptId: string, key: string, input: unknown, requestId: string) {
  const parsed = replacementRequest.safeParse(input)
  if (!parsed.success) throw new IntakeError(400, 'INVALID_REQUEST')
  const request = parsed.data
  if (request.appId !== store.manifest.appId) throw new IntakeError(403, 'SCOPE_DENIED')
  const digest = createHash('sha256').update(JSON.stringify([attemptId, request])).digest()
  return inTransaction(store.pool, async client => {
    await client.query('SELECT 1 FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE', [store.contextId])
    const { rows: [old] } = await client.query('SELECT * FROM publisher.attempt_replacements WHERE actor_id=$1 AND command_key=$2', [actorId, key])
    if (old) {
      if (old.context_id !== store.contextId || !Buffer.from(old.request_digest).equals(digest)) throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
      return receipt(request.appId, old)
    }
    if (Date.parse(request.validUntil) <= Date.now() || Date.parse(request.validUntil) > Date.now() + 300000) throw new IntakeError(409, 'PLAN_EXPIRED')
    const { rows: [attempt] } = await client.query(`SELECT t.revision,t.state,t.tx_hash,t.family_id,f.signer_account_id,f.resolution
      FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id
      WHERE t.id=$1 AND f.context_id=$2 FOR UPDATE OF t`, [attemptId, store.contextId])
    if (!attempt) throw new IntakeError(404, 'ATTEMPT_NOT_FOUND')
    if (attempt.revision !== request.expectedRevision) throw new IntakeError(409, 'REVISION_CONFLICT', false, { currentRevision: attempt.revision })
    if (attempt.state !== 'SUBMITTED' || attempt.resolution !== 'OPEN' || !attempt.tx_hash || dbHex(attempt.tx_hash) !== request.expectedTxHash) throw new IntakeError(409, 'REPLACEMENT_STALE')
    const { rows: [row] } = await client.query(`INSERT INTO publisher.attempt_replacements
      (context_id,account_id,family_id,source_attempt_id,actor_id,command_key,request_digest,expected_revision,plan_sha256,request,reason,request_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING *`,
      [store.contextId, attempt.signer_account_id, attempt.family_id, attemptId, actorId, key, digest, request.expectedRevision, Buffer.from(request.planSha256, 'hex'), request, request.reason, requestId])
    if (!row) throw new IntakeError(409, 'REPLACEMENT_PENDING')
    return receipt(request.appId, row)
  })
}
export async function readNonce(store: AdmissionStore, payer: string) {
  return inTransaction(store.pool, async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const { rows: [account] } = await client.query(`SELECT a.id,a.initial_nonce,a.next_nonce,a.paused_reason,
      EXISTS(SELECT 1 FROM publisher.nonce_families f WHERE f.signer_account_id=a.id AND f.context_id<>$1 AND f.resolution IN ('OPEN','MINED_SUCCESS','MINED_REVERT')) AS other_context_active
      FROM publisher.signer_accounts a
      JOIN publisher.sender_budgets b ON b.account_id=a.id WHERE b.context_id=$1 AND a.address=$2 AND a.chain_id=$3`,
      [store.contextId, Buffer.from(payer.slice(2), 'hex'), String(store.manifest.domain.chainId)])
    if (!account) throw new IntakeError(404, 'SENDER_NOT_FOUND')
    const { rows } = await client.query(`SELECT f.id,f.account_nonce,b.transport,t.id AS attempt_id,t.generation,t.state,t.tx_hash,t.revision
      FROM publisher.nonce_families f LEFT JOIN publisher.batches b ON b.id=f.batch_id
      CROSS JOIN LATERAL (SELECT * FROM publisher.tx_attempts WHERE family_id=f.id ORDER BY generation DESC LIMIT 1) t
      WHERE f.signer_account_id=$1 AND f.context_id=$2 AND f.resolution IN ('OPEN','MINED_SUCCESS','MINED_REVERT') ORDER BY f.account_nonce LIMIT 51`, [account.id, store.contextId])
    return nonceView.parse({ appId: store.manifest.appId, chainId: String(store.manifest.domain.chainId), payer, accountId: account.id,
      initialNonce: account.initial_nonce, nextNonce: account.next_nonce, paused: Boolean(account.paused_reason), hasMore: rows.length > 50,
      otherContextActiveFamilies: account.other_context_active,
      activeFamilies: rows.slice(0, 50).map(row => ({ attemptId: row.attempt_id, familyId: row.id, payer, nonce: row.account_nonce, generation: row.generation,
        state: row.state, txHash: row.tx_hash ? dbHex(row.tx_hash) : null, revision: row.revision, transport: row.transport ?? 'CALLDATA' })),
      budget: await readSenderBudget(client, store.contextId, store.manifest.appId),
    })
  })
}
