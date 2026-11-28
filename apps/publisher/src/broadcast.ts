import type { Pool } from 'pg'
import { bytes32 } from '@blobbus/protocol'
import { randomUUID } from 'node:crypto'
import { keccak256 } from 'viem'
import {
  dbHex,
  guardedAccount,
  inTransaction,
  type SenderLease,
} from './sender-account.js'
import type { RawSender } from './chain-observation.js'

// Both the initial send and a reconciled rebroadcast read bytes from committed storage.
export async function broadcast(
  db: Pool,
  contextId: string,
  lease: SenderLease,
  attemptId: string,
  sourceId: string,
  send: RawSender,
  expectedState: 'SIGNED' | 'UNKNOWN' = 'SIGNED',
  expectedRevision?: string,
) {
  if (!/^[A-Za-z0-9_.-]{1,96}$/.test(sourceId))
    throw new Error('INVALID_SOURCE_ID')
  if (expectedState === 'UNKNOWN' && !expectedRevision)
    throw new Error('RECONCILE_REQUIRED')
  const observationId = randomUUID()
  const data = await inTransaction(db, async (c) => {
    const runtime = await c.query(
      'SELECT dispatch_paused FROM publisher.admission_counters WHERE context_id=$1 FOR SHARE',
      [contextId],
    )
    if (runtime.rows[0]?.dispatch_paused) throw new Error('DISPATCH_PAUSED')
    const account = await guardedAccount(c, lease)
    if (account.paused_reason) throw new Error(account.paused_reason)
    const {
      rows: [a],
    } = await c.query(
      `SELECT t.* FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id
      WHERE t.id=$1 AND f.context_id=$2 AND f.signer_account_id=$3 AND f.resolution='OPEN' AND t.state=$4
      AND NOT EXISTS(SELECT FROM publisher.nonce_families lower WHERE lower.signer_account_id=f.signer_account_id AND lower.account_nonce<f.account_nonce AND lower.resolution='OPEN')
      FOR UPDATE OF t`,
      [attemptId, contextId, lease.accountId, expectedState],
    )
    if (
      !a ||
      (expectedRevision !== undefined && a.revision !== expectedRevision)
    )
      throw new Error('ATTEMPT_STATE_CHANGED')
    const hash = bytes32(dbHex(a.tx_hash))
    if (keccak256(a.raw_transaction) !== hash)
      throw new Error('SIGNED_BYTES_CORRUPT')
    await c.query(
      "UPDATE publisher.tx_attempts SET state='SUBMITTING',revision=revision+1,fence_at_write=$2 WHERE id=$1",
      [attemptId, lease.token],
    )
    await c.query(
      'INSERT INTO publisher.tx_send_observations(id,attempt_id,source_id) VALUES($1,$2,$3)',
      [observationId, attemptId, sourceId],
    )
    return {
      hash,
      bytes: dbHex(a.network_bytes),
      revision: String(BigInt(a.revision) + 1n),
    }
  })
  let accepted = false
  try {
    accepted = bytes32(await send(data.bytes)) === data.hash
  } catch {
    /* Ambiguous transport outcome. */
  }
  await inTransaction(db, async (c) => {
    await guardedAccount(c, lease)
    await c.query(
      'UPDATE publisher.tx_send_observations SET finished_at=clock_timestamp(),outcome=$2 WHERE id=$1 AND finished_at IS NULL',
      [observationId, accepted ? 'ACCEPTED' : 'UNKNOWN'],
    )
    const updated = await c.query(
      "UPDATE publisher.tx_attempts SET state=$2,revision=revision+1,fence_at_write=$3 WHERE id=$1 AND revision=$4 AND state='SUBMITTING' RETURNING family_id",
      [
        attemptId,
        accepted ? 'SUBMITTED' : 'UNKNOWN',
        lease.token,
        data.revision,
      ],
    )
    if (accepted && updated.rowCount)
      await c.query(
        `UPDATE publisher.queue_items SET state='DISPATCHED',revision=revision+1 WHERE batch_id=(SELECT batch_id FROM publisher.nonce_families WHERE id=$1) AND state='RESERVED'`,
        [updated.rows[0].family_id],
      )
  })
  return accepted ? 'SUBMITTED' : 'UNKNOWN'
}
