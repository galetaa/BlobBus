import { dbBytes, inTransaction } from '@blobbus/db/transaction'
import { z } from 'zod'
import { keccak256, numberToHex, hexToBytes } from 'viem'
import { address, bytes32, uint64, type Address } from '@blobbus/protocol'
import { minedAccountNonce, type CallRpc } from '@blobbus/chain'
import type { Pool } from 'pg'
import type { ApplicationManifest } from '@blobbus/config'

const hash = z.string().transform(bytes32)
const addr = z.string().transform((v) => address(v.toLowerCase()))
const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/)
  .transform((v) => BigInt(v))
export const recoveryHeader = z.object({ number: quantity, hash })
const identity = z.object({ from: addr, nonce: quantity })
const tx = identity.extend({
  hash,
  blockNumber: quantity,
  blockHash: hash,
  transactionIndex: quantity,
  to: addr.nullable(),
  input: z.string().regex(/^0x(?:[a-f0-9]{2})*$/),
  blobVersionedHashes: z
    .array(z.string().regex(/^0x01[0-9a-f]{62}$/))
    .min(1)
    .optional(),
})
const receipt = z.object({
  transactionHash: hash,
  blockHash: hash,
  blockNumber: quantity,
  transactionIndex: quantity,
  from: addr,
  to: addr.nullable(),
  status: z.enum(['0x0', '0x1']),
  effectiveGasPrice: quantity,
  gasUsed: quantity,
  blobGasUsed: quantity.optional(),
  blobGasPrice: quantity.optional(),
})

// Find the block whose post-state first includes the nonce. A pruned source
// can fail the lookup; absence of a result never authorizes an allocation.
export async function locateMinedTransaction(
  rpc: CallRpc,
  payer: Address,
  nonce: bigint,
  upper: bigint,
) {
  let hi = upper,
    lo = 0n
  // A recent consumption should use recent state even on a pruned RPC.
  for (let distance = 1n; hi > 0n; distance *= 2n) {
    const probe = upper > distance ? upper - distance : 0n
    if ((await minedAccountNonce(rpc, payer, numberToHex(probe))) <= nonce) {
      lo = probe + 1n
      break
    }
    hi = probe
  }
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if ((await minedAccountNonce(rpc, payer, numberToHex(mid))) > nonce)
      hi = mid
    else lo = mid + 1n
  }
  const block = recoveryHeader
    .extend({ transactions: z.array(z.unknown()) })
    .parse(await rpc('eth_getBlockByNumber', [numberToHex(lo), true]))
  if (block.number !== lo) throw new Error('RPC_CONTRADICTION')
  const matches = block.transactions.flatMap((item, index) => {
    const identityFields = identity.parse(item)
    return identityFields.from === payer && identityFields.nonce === nonce
      ? [{ item, index }]
      : []
  })
  if (matches.length !== 1) throw new Error('CONSUMING_TRANSACTION_UNRESOLVED')
  const { item, index } = matches[0]!,
    t = tx.parse(item)
  const r = receipt.parse(await rpc('eth_getTransactionReceipt', [t.hash]))
  if (
    t.blockNumber !== lo ||
    t.blockHash !== block.hash ||
    t.transactionIndex !== BigInt(index) ||
    r.from !== payer ||
    r.to !== t.to ||
    r.transactionHash !== t.hash ||
    r.blockHash !== block.hash ||
    r.blockNumber !== lo ||
    r.transactionIndex !== t.transactionIndex ||
    (r.blobGasPrice === undefined) !== (r.blobGasUsed === undefined) ||
    BigInt(t.blobVersionedHashes?.length ?? 0) * 131072n !==
      (r.blobGasUsed ?? 0n)
  )
    throw new Error('RPC_CONTRADICTION')
  const input = hexToBytes(`0x${t.input.slice(2)}`)
  return {
    nonce: String(nonce),
    transactionHash: t.hash,
    blockNumber: String(lo),
    blockHash: block.hash,
    transactionIndex: String(t.transactionIndex),
    payer,
    destination: t.to,
    inputKeccak256: keccak256(input),
    inputBytes: input.length,
    blobVersionedHashes: t.blobVersionedHashes ?? [],
    receiptStatus: r.status === '0x1' ? 'SUCCESS' : 'REVERT',
    actualWei: String(
      r.gasUsed * r.effectiveGasPrice +
        (r.blobGasPrice ?? 0n) * (r.blobGasUsed ?? 0n),
    ),
  }
}

export async function recoveryAccount(
  db: Pick<Pool, 'query'>,
  manifest: ApplicationManifest,
  contextId: string,
  accountId: string,
  startBlock: string,
) {
  const {
    rows: [account],
  } = await db.query(
    `SELECT encode(a.address,'hex') AS payer,a.initial_nonce,a.next_nonce,a.paused_reason,b.total_wei,b.finalized_wei,b.reserved_wei,b.revision
    FROM publisher.signer_accounts a JOIN publisher.sender_budgets b ON b.account_id=a.id AND b.chain_id=a.chain_id
    JOIN publisher.contexts x ON x.id=b.context_id WHERE a.id=$1 AND x.id=$2 AND x.chain_id=$3
    AND x.registry=decode($4,'hex') AND x.app_id=decode($5,'hex') AND x.deployment_start_block=$6`,
    [
      accountId,
      contextId,
      String(manifest.domain.chainId),
      manifest.domain.verifyingContract.slice(2),
      manifest.appId.slice(2),
      startBlock,
    ],
  )
  if (!account) throw new Error('SENDER_CONFIGURATION_MISMATCH')
  return account
}

export async function investigateNonce(
  db: Pool,
  rpc: CallRpc,
  manifest: ApplicationManifest,
  contextId: string,
  accountId: string,
  startBlock: string,
  requested?: string,
) {
  const account = await recoveryAccount(
    db,
    manifest,
    contextId,
    accountId,
    startBlock,
  )
  const payer = address('0x' + account.payer),
    next = BigInt(uint64(account.next_nonce))
  const head = recoveryHeader.parse(
    await rpc('eth_getBlockByNumber', ['latest', false]),
  )
  const latest = await minedAccountNonce(rpc, payer, numberToHex(head.number))
  const report = {
    chainId: String(manifest.domain.chainId),
    registry: manifest.domain.verifyingContract,
    payer,
    accountId,
    contextId,
    restoredNextNonce: String(next),
    minedNonce: String(latest),
    observedBlock: String(head.number),
    observedBlockHash: head.hash,
    pausedReason: account.paused_reason,
  }
  let selected: bigint | undefined
  if (requested !== undefined) {
    selected = BigInt(uint64(requested))
    if (selected < BigInt(account.initial_nonce) || selected >= latest)
      throw new Error('NONCE_OUTSIDE_MINED_RANGE')
  } else if (latest > next) selected = next
  else {
    const {
      rows: [open],
    } = await db.query(
      `SELECT account_nonce FROM publisher.nonce_families WHERE signer_account_id=$1 AND resolution='OPEN' AND account_nonce<$2 ORDER BY account_nonce LIMIT 1`,
      [accountId, String(latest)],
    )
    if (open) selected = BigInt(open.account_nonce)
  }
  const evidence =
    selected === undefined
      ? null
      : await locateMinedTransaction(rpc, payer, selected, head.number)
  let known = false
  if (evidence) {
    const matching = await db.query(
      `SELECT 1 FROM publisher.nonce_families f JOIN publisher.tx_attempts t ON t.family_id=f.id
      WHERE f.signer_account_id=$1 AND f.account_nonce=$2 AND t.tx_hash=$3 AND f.resolution<>'CANCELLED'`,
      [accountId, evidence.nonce, dbBytes(evidence.transactionHash)],
    )
    known = Boolean(matching.rowCount)
  }
  const stable = recoveryHeader.parse(
    await rpc('eth_getBlockByNumber', [numberToHex(head.number), false]),
  )
  if (stable.number !== head.number || stable.hash !== head.hash)
    throw new Error('HEAD_CHANGED')
  return {
    ...report,
    state: evidence
      ? known
        ? 'KNOWN_MINED_GENERATION'
        : 'UNEXPECTED_NONCE_CONSUMED'
      : 'NO_UNRESERVED_MINED_NONCE',
    evidence,
  }
}

// A separate operator action records the observed receipt. It has no authority
// to change the reserved nonce, resume the payer, or book a finalized debit.
export async function recordNonceEvidence(
  db: Pool,
  report: Awaited<ReturnType<typeof investigateNonce>>,
  sourceId: string,
  genesisHash: string,
) {
  const e = report.evidence
  if (!e || report.state !== 'UNEXPECTED_NONCE_CONSUMED')
    throw new Error('NO_MISSING_NONCE_EVIDENCE')
  return inTransaction(db, async (c) => {
    const {
      rows: [a],
    } = await c.query(
      'SELECT next_nonce,paused_reason FROM publisher.signer_accounts WHERE id=$1 FOR UPDATE',
      [report.accountId],
    )
    if (!a || a.next_nonce !== report.restoredNextNonce)
      throw new Error('RECOVERY_ACCOUNT_CHANGED')
    if (a.paused_reason && a.paused_reason !== 'UNEXPECTED_NONCE_CONSUMED')
      throw new Error('RECOVERY_ACCOUNT_HALTED')
    const recorded = await c.query(
      "SELECT 1 FROM publisher.nonce_families f JOIN publisher.tx_attempts t ON t.family_id=f.id WHERE f.signer_account_id=$1 AND f.account_nonce=$2 AND t.tx_hash=$3 AND f.resolution<>'CANCELLED'",
      [report.accountId, e.nonce, dbBytes(e.transactionHash)],
    )
    if (recorded.rowCount) throw new Error('MINED_GENERATION_ALREADY_KNOWN')
    if (!a.paused_reason)
      await c.query(
        "UPDATE publisher.signer_accounts SET paused_reason='UNEXPECTED_NONCE_CONSUMED' WHERE id=$1",
        [report.accountId],
      )
    const key = [report.accountId, e.nonce, dbBytes(e.blockHash)]
    await c.query(
      `INSERT INTO publisher.recovery_nonce_observations(signer_account_id,account_nonce,block_hash,tx_hash,block_number,evidence,source_id,genesis_hash,observed_head_hash,observed_head_number)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [
        ...key,
        dbBytes(e.transactionHash),
        e.blockNumber,
        e,
        sourceId,
        dbBytes(bytes32(genesisHash)),
        dbBytes(report.observedBlockHash),
        report.observedBlock,
      ],
    )
    const {
      rows: [saved],
    } = await c.query(
      `SELECT first_observed_at,source_id FROM publisher.recovery_nonce_observations
      WHERE signer_account_id=$1 AND account_nonce=$2 AND block_hash=$3 AND evidence=$4::jsonb AND genesis_hash=$5`,
      [...key, e, dbBytes(bytes32(genesisHash))],
    )
    if (!saved) throw new Error('RECOVERY_EVIDENCE_CONTRADICTION')
    return {
      recordedAt: saved.first_observed_at.toISOString(),
      firstSourceId: saved.source_id,
      pausedReason: 'UNEXPECTED_NONCE_CONSUMED',
    }
  })
}
