import type { EstimationPolicy } from '@blobbus/chain'
import type { Pool, PoolClient } from 'pg'
import { address, uint64, uint256, type Address } from '@blobbus/protocol'
import { dbBytes, inTransaction } from '@blobbus/db/transaction'
export { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'
// An operator supplies a reconciled initial nonce for a dedicated payer. Repeated
// provisioning verifies the original contract, including after next_nonce advanced.
export async function provisionSender(
  db: Pool,
  contextId: string,
  payer: Address,
  initialNonce: string,
  cap: string,
  fees?: Pick<
    EstimationPolicy,
    'maxFeePerGas' | 'maxPriorityFeePerGas' | 'maxFeePerBlobGas' | 'maxGasLimit'
  >,
) {
  address(payer)
  uint64(initialNonce)
  uint256(cap)
  return inTransaction(db, async (c) => {
    await c.query('SET LOCAL ROLE bb_migrator')
    await c.query(
      'SELECT 1 FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
      [contextId],
    )
    await c.query(
      `INSERT INTO publisher.signer_accounts(chain_id,address,initial_nonce,next_nonce)
      SELECT chain_id,$2,$3,$3 FROM publisher.contexts WHERE id=$1 ON CONFLICT DO NOTHING`,
      [contextId, dbBytes(payer), initialNonce],
    )
    const {
      rows: [a],
    } = await c.query(
      `SELECT a.id,a.chain_id FROM publisher.signer_accounts a JOIN publisher.contexts x USING(chain_id)
      WHERE x.id=$1 AND a.address=$2 AND initial_nonce=$3 FOR UPDATE OF a`,
      [contextId, dbBytes(payer), initialNonce],
    )
    if (!a) throw new Error('SENDER_CONFIGURATION_MISMATCH')
    await c.query(
      `INSERT INTO publisher.sender_budgets(context_id,account_id,chain_id,total_wei) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [contextId, a.id, a.chain_id, cap],
    )
    const {
      rows: [budget],
    } = await c.query(
      `SELECT b.total_wei,p.deployment_budget,p.max_fee,p.priority_fee,p.blob_fee,p.gas_cap
      FROM publisher.sender_budgets b LEFT JOIN publisher.sender_policy_bindings p USING(context_id,account_id)
      WHERE b.context_id=$1 AND b.account_id=$2`,
      [contextId, a.id],
    )
    if ((budget.deployment_budget ?? budget.total_wei) !== cap)
      throw new Error('SENDER_CONFIGURATION_MISMATCH')
    if (fees) {
      const values = [
        fees.maxFeePerGas,
        fees.maxPriorityFeePerGas,
        fees.maxFeePerBlobGas,
        fees.maxGasLimit,
      ].map((v) => uint256(String(v)))
      if (budget.deployment_budget !== null) {
        if (
          [
            budget.max_fee,
            budget.priority_fee,
            budget.blob_fee,
            budget.gas_cap,
          ].some((v, i) => v !== values[i])
        )
          throw new Error('SENDER_CONFIGURATION_MISMATCH')
      } else {
        const binding = await c.query(
          'INSERT INTO publisher.sender_policy_bindings(context_id,account_id,deployment_budget,max_fee,priority_fee,blob_fee,gas_cap) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(context_id) DO NOTHING',
          [contextId, a.id, cap, ...values],
        )
        if (!binding.rowCount) throw new Error('SENDER_CONFIGURATION_MISMATCH')
        // A deployment may already pin a financial policy in its baseline.
        await c.query(
          `UPDATE publisher.sender_budgets b SET total_wei=(p.document->'money'->>'totalBudgetWei')::numeric,revision=b.revision+1
          FROM publisher.admission_counters s JOIN publisher.policy_versions p ON p.context_id=s.context_id AND p.version=s.policy_version
          WHERE b.context_id=$1 AND b.account_id=$2 AND s.context_id=b.context_id AND p.document->'money' IS NOT NULL
          AND b.total_wei<>(p.document->'money'->>'totalBudgetWei')::numeric`,
          [contextId, a.id],
        )
      }
    }
    return String(a.id)
  })
}

export interface SenderLease {
  accountId: string
  workerId: string
  token: string
}
function duration(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647)
    throw new RangeError('INVALID_LEASE_DURATION')
  return ms
}
export async function claimSender(
  db: Pool,
  accountId: string,
  workerId: string,
  leaseMs = 15000,
): Promise<SenderLease | null> {
  const {
    rows: [r],
  } = await db.query(
    `UPDATE publisher.signer_accounts SET lease_owner=$2, lease_until=clock_timestamp()+$3::int * interval '1 millisecond',
    fencing_token=fencing_token+1 WHERE id=$1 AND (lease_until IS NULL OR lease_until<=clock_timestamp()) RETURNING fencing_token`,
    [accountId, workerId, duration(leaseMs)],
  )
  return r ? { accountId, workerId, token: r.fencing_token } : null
}
export async function renewSender(
  db: Pool,
  lease: SenderLease,
  leaseMs = 15000,
) {
  const result = await db.query(
    `UPDATE publisher.signer_accounts SET lease_until=clock_timestamp()+$4::int * interval '1 millisecond'
    WHERE id=$1 AND lease_owner=$2 AND fencing_token=$3 AND lease_until>clock_timestamp()`,
    [lease.accountId, lease.workerId, lease.token, duration(leaseMs)],
  )
  if (!result.rowCount) throw new Error('LEASE_LOST')
}
export async function guardedAccount(c: PoolClient, lease: SenderLease) {
  const {
    rows: [account],
  } = await c.query(
    `SELECT * FROM publisher.signer_accounts WHERE id=$1 AND lease_owner=$2 AND fencing_token=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
    [lease.accountId, lease.workerId, lease.token],
  )
  if (!account) throw new Error('LEASE_LOST')
  return account
}

// next_nonce is the first position outside all locally reserved families.
// An observed mined nonce beyond it must survive restart as a durable halt.
export async function checkRestoredNonce(
  db: Pool,
  lease: SenderLease,
  payer: Address,
  latest: bigint,
) {
  return inTransaction(db, async (c) => {
    const a = await guardedAccount(c, lease)
    if (!dbBytes(payer).equals(a.address))
      throw new Error('SENDER_CONFIGURATION_MISMATCH')
    if (a.paused_reason) return String(a.paused_reason)
    if (latest <= BigInt(a.next_nonce)) return null
    await c.query(
      "UPDATE publisher.signer_accounts SET paused_reason='UNEXPECTED_NONCE_CONSUMED' WHERE id=$1",
      [a.id],
    )
    return 'UNEXPECTED_NONCE_CONSUMED'
  })
}
