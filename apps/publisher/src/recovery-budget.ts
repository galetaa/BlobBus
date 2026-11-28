import { finalizedBlock, minedAccountNonce, type CallRpc } from '@blobbus/chain'
import type { ApplicationManifest } from '@blobbus/config'
import { inTransaction } from '@blobbus/db/transaction'
import { address, bytes32, uint64 } from '@blobbus/protocol'
import type { Pool, PoolClient } from 'pg'
import { createHash } from 'node:crypto'
import { numberToHex } from 'viem'
import {
  locateMinedTransaction,
  recoveryAccount,
  recoveryHeader,
} from './nonce-investigation.js'

type ChainEntry = Awaited<ReturnType<typeof locateMinedTransaction>>
interface Generation {
  context_id: string
  account_nonce: string
  resolution: string
  hash: string | null
  finalized_block: string | null
  finalized_number: string | null
  success: boolean | null
  actual_wei: string | null
  reserved: string
  released: string
  debit: string | null
}
function compare(entry: ChainEntry, generations: Generation[]) {
  const known = generations.find((row) => row.hash === entry.transactionHash)
  const settled = generations.filter((row) => row.finalized_block !== null)
  if (
    settled.length &&
    (settled.length !== 1 ||
      settled[0] !== known ||
      known?.finalized_block !== entry.blockHash ||
      known.finalized_number !== entry.blockNumber ||
      known.success !== (entry.receiptStatus === 'SUCCESS') ||
      known.actual_wei !== entry.actualWei)
  )
    return 'FINALIZED_HISTORY_CONFLICT'
  if (generations.some((r) => r.debit !== null && r !== known))
    return 'LEDGER_MISMATCH'
  if (!known) return 'UNKNOWN_TRANSACTION'
  const resolved =
    known.resolution === 'FINAL_SUCCESS' || known.resolution === 'FINAL_REVERT'
  if (!settled.length && !resolved && known.debit === null)
    return 'AWAITING_SETTLEMENT'
  return resolved &&
    settled.length === 1 &&
    known.debit === entry.actualWei &&
    known.reserved === known.released &&
    BigInt(known.reserved) >= BigInt(entry.actualWei) &&
    known.resolution ===
      (entry.receiptStatus === 'SUCCESS' ? 'FINAL_SUCCESS' : 'FINAL_REVERT')
    ? 'MATCHED'
    : 'LEDGER_MISMATCH'
}

export interface AuditOptions {
  from?: string | undefined
  anchorNumber?: string | undefined
  anchorHash?: string | undefined
  limit?: string | undefined
}
export async function auditRecoveryBudget(
  db: Pool,
  rpc: CallRpc,
  manifest: ApplicationManifest,
  contextId: string,
  accountId: string,
  deploymentStart: string,
  options: AuditOptions,
  snapshot?: PoolClient,
) {
  const limit = BigInt(uint64(options.limit ?? '32'))
  if (limit < 1n || limit > 128n) throw new Error('AUDIT_PAGE_LIMIT')
  if (
    (options.anchorNumber === undefined) !==
      (options.anchorHash === undefined) ||
    (options.from !== undefined && options.anchorNumber === undefined)
  )
    throw new Error('AUDIT_ANCHOR_REQUIRED')
  const account = await recoveryAccount(
    snapshot ?? db,
    manifest,
    contextId,
    accountId,
    deploymentStart,
  )
  const payer = address('0x' + account.payer)
  const latest = await finalizedBlock(rpc)
  if (latest === null) throw new Error('FINALITY_UNAVAILABLE')
  const finalized = recoveryHeader.parse(latest)
  const anchor =
    options.anchorNumber === undefined
      ? finalized
      : {
          number: BigInt(uint64(options.anchorNumber)),
          hash: bytes32(options.anchorHash),
        }
  if (anchor.number > finalized.number)
    throw new Error('AUDIT_ANCHOR_NOT_FINALIZED')
  async function checkCanonical(expected: typeof anchor) {
    const block = recoveryHeader.parse(
      await rpc('eth_getBlockByNumber', [numberToHex(expected.number), false]),
    )
    if (block.number !== expected.number || block.hash !== expected.hash)
      throw new Error('FINALITY_SOURCE_MISMATCH')
  }
  if (anchor.number !== finalized.number) await checkCanonical(finalized)
  else if (anchor.hash !== finalized.hash)
    throw new Error('FINALITY_SOURCE_MISMATCH')
  await checkCanonical(anchor)
  const mined = await minedAccountNonce(rpc, payer, numberToHex(anchor.number))
  const from = BigInt(uint64(options.from ?? account.initial_nonce))
  if (
    from < BigInt(account.initial_nonce) ||
    (from > mined && from !== BigInt(account.initial_nonce))
  )
    throw new Error('AUDIT_NONCE_OUT_OF_RANGE')
  const entries: ChainEntry[] = []
  for (let nonce = from; nonce < mined && nonce < from + limit; nonce++)
    entries.push(await locateMinedTransaction(rpc, payer, nonce, anchor.number))
  await checkCanonical(anchor)
  // All local comparisons use one restored database snapshot, acquired after RPC I/O.
  async function compareLocal(c: PoolClient) {
    const current = await recoveryAccount(
      c,
      manifest,
      contextId,
      accountId,
      deploymentStart,
    )
    if (
      current.payer !== account.payer ||
      current.initial_nonce !== account.initial_nonce
    )
      throw new Error('RECOVERY_ACCOUNT_CHANGED')
    const until = from + BigInt(entries.length)
    const { rows } = await c.query<Generation>(
      `WITH page AS (
        SELECT id,context_id,account_nonce,resolution FROM publisher.nonce_families
        WHERE signer_account_id=$1 AND account_nonce >= $2 AND account_nonce < $3 AND resolution<>'CANCELLED'
      ), funds AS (
        SELECT l.family_id,sum(l.amount_wei) FILTER (WHERE l.kind='RESERVE') AS reserved,
          sum(l.amount_wei) FILTER (WHERE l.kind='RELEASE') AS released
        FROM publisher.budget_ledger l JOIN page f ON f.id=l.family_id GROUP BY l.family_id
      )
      SELECT f.context_id,f.account_nonce,f.resolution,'0x'||encode(t.tx_hash,'hex') AS hash,
        '0x'||encode(r.block_hash,'hex') AS finalized_block,r.block_number AS finalized_number,r.success,r.actual_wei,
        l.amount_wei AS debit,coalesce(funds.reserved,0)::text AS reserved,coalesce(funds.released,0)::text AS released
      FROM page f LEFT JOIN publisher.tx_attempts t ON t.family_id=f.id
      LEFT JOIN publisher.receipt_observations r ON r.attempt_id=t.id AND r.finalized
      LEFT JOIN publisher.budget_ledger l ON l.attempt_id=t.id AND l.kind='ACTUAL'
      LEFT JOIN funds ON funds.family_id=f.id`,
      [accountId, String(from), String(until)],
    )
    const {
      rows: [ledger],
    } = await c.query(
      `SELECT coalesce(sum(amount_wei) FILTER(WHERE kind='ACTUAL'),0)::text AS finalized,
      coalesce(sum(CASE kind WHEN 'RESERVE' THEN amount_wei WHEN 'RELEASE' THEN -amount_wei END),0)::text AS reserved
      FROM publisher.budget_ledger WHERE account_id=$1 AND context_id=$2`,
      [accountId, contextId],
    )
    const {
      rows: [history],
    } = await c.query(
      `SELECT
        EXISTS (SELECT 1 FROM publisher.receipt_observations r JOIN publisher.tx_attempts t ON t.id=r.attempt_id
          JOIN publisher.nonce_families f ON f.id=t.family_id
          WHERE f.signer_account_id=$1 AND r.finalized AND r.block_number<=$2
            AND (f.account_nonce>=$3 OR f.account_nonce<$4)) AS "finalReceiptOutsideNonceRange",
        EXISTS (SELECT 1 FROM publisher.budget_ledger l WHERE l.account_id=$1 AND l.context_id=$5 AND l.kind='ACTUAL'
          AND NOT EXISTS (SELECT 1 FROM publisher.receipt_observations r WHERE r.attempt_id=l.attempt_id AND r.finalized)) AS "debitWithoutFinalReceipt",
        EXISTS (SELECT 1 FROM publisher.receipt_observations r JOIN publisher.tx_attempts t ON t.id=r.attempt_id
          JOIN publisher.nonce_families f ON f.id=t.family_id
          WHERE f.signer_account_id=$1 AND r.finalized AND r.block_number>$6) AS "localFinalityAheadOfSource"`,
      [
        accountId,
        String(anchor.number),
        String(mined),
        account.initial_nonce,
        contextId,
        String(finalized.number),
      ],
    )
    let unknown = 0n,
      matched = 0n,
      observed = 0n
    const comparisons = entries.map((entry) => {
      const family = rows.filter((r) => r.account_nonce === entry.nonce)
      const status = compare(entry, family)
      const owner =
        family.find((r) => r.hash === entry.transactionHash)?.context_id ?? null
      observed += BigInt(entry.actualWei)
      if (owner === null) unknown += BigInt(entry.actualWei)
      if (status === 'MATCHED' && owner === contextId)
        matched += BigInt(entry.actualWei)
      return { ...entry, status, signedContextId: owner }
    })
    const countersMatch =
      ledger.finalized === current.finalized_wei &&
      ledger.reserved === current.reserved_wei
    return {
      chainId: String(manifest.domain.chainId),
      registry: manifest.domain.verifyingContract,
      payer,
      accountId,
      contextId,
      anchorNumber: String(anchor.number),
      anchorHash: anchor.hash,
      finalizedNonce: String(mined),
      initialNonce: String(account.initial_nonce),
      restoredNextNonce: String(current.next_nonce),
      pausedReason: current.paused_reason,
      fromNonce: String(from),
      nextPageNonce: until < mined ? String(until) : null,
      entries: comparisons,
      pagePaidWei: String(observed),
      pageUnattributedWei: String(unknown),
      pageMatchedContextWei: String(matched),
      budget: {
        revision: current.revision,
        capWei: current.total_wei,
        finalizedWei: current.finalized_wei,
        reservedWei: current.reserved_wei,
        ledgerFinalizedWei: ledger.finalized,
        ledgerReservedWei: ledger.reserved,
        countersMatch,
      },
      history,
      needsReview:
        !countersMatch ||
        history.finalReceiptOutsideNonceRange ||
        history.debitWithoutFinalReceipt ||
        history.localFinalityAheadOfSource ||
        comparisons.some((e) => e.status !== 'MATCHED'),
    }
  }
  if (snapshot) return compareLocal(snapshot)
  return inTransaction(db, async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    return compareLocal(c)
  })
}

type BudgetPage = Awaited<ReturnType<typeof auditRecoveryBudget>>

// Keep a single repeatable-read snapshot on the isolated database for the
// whole audit. A stream without its END record is an incomplete audit.
export async function auditAllRecoveryCosts(
  db: Pool,
  rpc: CallRpc,
  manifest: ApplicationManifest,
  contextId: string,
  accountId: string,
  startBlock: string,
  options: AuditOptions,
  writePage: (line: string) => Promise<void>,
) {
  if (options.from !== undefined)
    throw new Error('FULL_AUDIT_REQUIRES_INITIAL_NONCE')
  const hash = createHash('sha256')
  return inTransaction(db, async (snapshot) => {
    await snapshot.query(
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY',
    )
    let next = options
    let pages = 0n,
      count = 0n,
      paid = 0n,
      unattributed = 0n,
      matched = 0n
    let needsReview = false
    let page: BudgetPage
    do {
      page = await auditRecoveryBudget(
        db,
        rpc,
        manifest,
        contextId,
        accountId,
        startBlock,
        next,
        snapshot,
      )
      const line = JSON.stringify({ kind: 'PAGE', page }) + '\n'
      await writePage(line)
      hash.update(line)
      pages++
      count += BigInt(page.entries.length)
      paid += BigInt(page.pagePaidWei)
      unattributed += BigInt(page.pageUnattributedWei)
      matched += BigInt(page.pageMatchedContextWei)
      needsReview ||= page.needsReview
      if (page.nextPageNonce !== null)
        next = {
          limit: options.limit,
          anchorHash: page.anchorHash,
          anchorNumber: page.anchorNumber,
          from: page.nextPageNonce,
        }
    } while (page.nextPageNonce !== null)
    const eligible = BigInt(page.finalizedNonce) - BigInt(page.initialNonce)
    if (count !== (eligible < 0n ? 0n : eligible))
      throw new Error('AUDIT_RANGE_INCOMPLETE')
    return {
      kind: 'END',
      pages: String(pages),
      entries: String(count),
      pagesSha256: hash.digest('hex'),
      chainId: page.chainId,
      registry: page.registry,
      accountId,
      contextId,
      payer: page.payer,
      initialNonce: page.initialNonce,
      finalizedNonce: page.finalizedNonce,
      anchorHash: page.anchorHash,
      anchorNumber: page.anchorNumber,
      pausedReason: page.pausedReason,
      paidWei: String(paid),
      unattributedWei: String(unattributed),
      matchedContextWei: String(matched),
      budget: page.budget,
      history: page.history,
      needsReview,
    }
  })
}
