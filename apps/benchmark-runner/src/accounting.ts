import {
  bytes32,
  uint256,
  MAX_PAYLOAD_BYTES,
  type Bytes32,
} from '@blobbus/protocol'

interface Attempt {
  txHash: Bytes32
  familyId: string
}
interface Spend {
  transport: 'BLOB' | 'CALLDATA'
  gasUsed: bigint
  effectiveGasPrice: bigint
  blobGasUsed: bigint
  blobGasPrice: bigint
}
interface Final extends Attempt, Spend {
  state: 'FINAL_SUCCESS' | 'FINAL_REVERT'
  blockNumber: bigint
  transactionIndex?: number
  purpose: 'DATA' | 'CHECKPOINT'
  // From verified, authorized reader evidence for this canonical occurrence.
  verifiedEventIds: readonly Bytes32[]
}
export type PaidReceipt =
  | Final
  | (Attempt & Spend & { state: 'PROVISIONAL' })
  | (Attempt & { state: 'ORPHANED' | 'UNKNOWN' })

function amount(tx: Spend) {
  for (const n of [
    tx.gasUsed,
    tx.effectiveGasPrice,
    tx.blobGasUsed,
    tx.blobGasPrice,
  ])
    uint256(String(n))
  if (!tx.gasUsed || (tx.transport === 'CALLDATA' && tx.blobGasUsed !== 0n))
    throw Error('INVALID_PAID_RECEIPT')
  return tx.gasUsed * tx.effectiveGasPrice + tx.blobGasUsed * tx.blobGasPrice
}

// One observation per signed hash in a fully enumerated run. familyId
// identifies the sender/nonce family across replacements. An orphan without
// a finalized sibling leaves the family unresolved even after the run stops.
export function paidLedger(
  receipts: readonly PaidReceipt[],
  payloadLengths: ReadonlyMap<Bytes32, number> = new Map(),
) {
  const families = new Set<string>(),
    mined = new Set<string>(),
    provisionalFamilies = new Set<string>(),
    hashes = new Set<Bytes32>()
  const final: Final[] = []
  let provisional = 0n,
    orphaned = 0
  for (const tx of receipts) {
    bytes32(tx.txHash)
    if (!tx.familyId || hashes.has(tx.txHash))
      throw Error('INVALID_ATTEMPT_IDENTITY')
    hashes.add(tx.txHash)
    families.add(tx.familyId)
    if (tx.state === 'ORPHANED') orphaned++
    if (tx.state === 'PROVISIONAL') {
      if (provisionalFamilies.has(tx.familyId))
        throw Error('CONFLICTING_CANONICAL_RECEIPTS')
      provisionalFamilies.add(tx.familyId)
      provisional += amount(tx)
    }
    if (tx.state === 'FINAL_SUCCESS' || tx.state === 'FINAL_REVERT') {
      if (mined.has(tx.familyId)) throw Error('CONFLICTING_FINALIZED_RECEIPTS')
      if (
        tx.transactionIndex !== undefined &&
        (!Number.isSafeInteger(tx.transactionIndex) || tx.transactionIndex < 0)
      )
        throw Error('INVALID_RECEIPT_POSITION')
      uint256(String(tx.blockNumber))
      mined.add(tx.familyId)
      final.push(tx)
    }
  }
  for (const id of provisionalFamilies)
    if (mined.has(id)) throw Error('CONFLICTING_CANONICAL_RECEIPTS')
  final.sort((a, b) => {
    if (a.blockNumber !== b.blockNumber)
      return a.blockNumber < b.blockNumber ? -1 : 1
    if (a.transactionIndex === undefined || b.transactionIndex === undefined)
      throw Error('TRANSACTION_ORDER_UNKNOWN')
    return a.transactionIndex - b.transactionIndex
  })
  const paid = { data: 0n, checkpoint: 0n, revert: 0n, duplicate: 0n }
  const unique = new Set<Bytes32>(),
    positions = new Set<string>(),
    totals = { BLOB: 0n, CALLDATA: 0n },
    entries = []
  let total = 0n,
    partialDuplicateTransactions = 0,
    paidWithoutVerifiedEvents = 0
  for (const tx of final) {
    const pos = tx.blockNumber + '/' + tx.transactionIndex
    if (positions.has(pos)) throw Error('CONFLICTING_FINALIZED_RECEIPTS')
    positions.add(pos)
    let kind: keyof typeof paid = 'data'
    let added = 0,
      duplicates = 0
    if (tx.state === 'FINAL_REVERT') kind = 'revert'
    else if (tx.purpose === 'CHECKPOINT') kind = 'checkpoint'
    else {
      for (const raw of tx.verifiedEventIds) {
        const id = bytes32(raw)
        if (unique.has(id)) duplicates++
        else {
          unique.add(id)
          added++
        }
      }
      if (!added && duplicates) kind = 'duplicate'
      else if (added && duplicates) partialDuplicateTransactions++
      else if (!added) paidWithoutVerifiedEvents++
    }
    const cost = amount(tx)
    paid[kind] += cost
    total += cost
    totals[tx.transport] += cost
    entries.push({
      txHash: tx.txHash,
      purpose: kind,
      newEvents: added,
      duplicateOccurrences: duplicates,
      actualWei: String(cost),
    })
  }
  let payloadBytes = 0n,
    unknownLengths = 0
  for (const id of unique) {
    const length = payloadLengths.get(id)
    if (length === undefined) {
      unknownLengths++
      continue
    }
    if (!Number.isInteger(length) || length < 0 || length > MAX_PAYLOAD_BYTES)
      throw Error('INVALID_VERIFIED_PAYLOAD_LENGTH')
    payloadBytes += BigInt(length)
  }
  const unresolved = families.size - mined.size
  return {
    completeness: unresolved ? 'UNRESOLVED' : 'COMPLETE',
    paidTransactions: final.length,
    uniqueFinalized: unique.size,
    uniquePayloadBytes: unknownLengths ? null : String(payloadBytes),
    unknownPayloadLengths: unknownLengths,
    costPerPayloadByte:
      !unknownLengths && payloadBytes && !unresolved
        ? {
            numeratorWei: String(total),
            denominatorBytes: String(payloadBytes),
          }
        : null,
    finalizedWei: String(total),
    provisionalWei: String(provisional),
    unresolvedFamilies: unresolved,
    orphaned,
    partialDuplicateTransactions,
    paidWithoutVerifiedEvents,
    costPerUnique:
      unique.size && !unresolved
        ? { numeratorWei: String(total), denominator: unique.size }
        : null,
    subtotalsWei: {
      data: String(paid.data),
      checkpoint: String(paid.checkpoint),
      revert: String(paid.revert),
      duplicate: String(paid.duplicate),
    },
    transportWei: {
      CALLDATA: String(totals.CALLDATA),
      BLOB: String(totals.BLOB),
    },
    entries,
  }
}
