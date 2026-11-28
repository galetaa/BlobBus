import type { Pool, PoolClient } from 'pg'
import {
  senderBudgetView,
  type SenderLimits,
} from '@blobbus/config/policy-view'

export function moneyAvailable(
  limits: SenderLimits,
  reservedWei: string,
  finalizedWei: string,
) {
  const remaining =
    BigInt(limits.totalBudgetWei) - BigInt(reservedWei) - BigInt(finalizedWei)
  return {
    reservedWei,
    finalizedWei,
    remainingWei: String(remaining < 0n ? 0n : remaining),
    overcommitted: remaining < 0n,
  }
}

export async function readSenderBudget(
  db: Pool | PoolClient,
  ctx: string,
  appId: string,
) {
  const {
    rows: [r],
  } = await db.query(
    'SELECT * FROM publisher.active_sender_limits WHERE context_id=$1',
    [ctx],
  )
  if (!r) return null
  const limits = {
    totalBudgetWei: r.total_wei,
    maxFeePerGas: r.active_fee,
    maxPriorityFeePerGas: r.active_tip,
    maxFeePerBlobGas: r.active_blob_fee,
    maxGasLimit: r.active_gas_cap,
  }
  return senderBudgetView.parse({
    appId,
    payer: '0x' + r.address.toString('hex'),
    version: r.policy_version,
    ledgerRevision: r.revision,
    limits,
    ...moneyAvailable(limits, r.reserved_wei, r.finalized_wei),
    deployment: {
      totalBudgetWei: r.deployment_budget,
      maxFeePerGas: r.max_fee,
      maxPriorityFeePerGas: r.priority_fee,
      maxFeePerBlobGas: r.blob_fee,
      maxGasLimit: r.gas_cap,
    },
  })
}
