import type { Transport } from '@blobbus/scheduler/cost'
import { digest } from './plan.js'
import { researchModel } from './experiments.js'
import type { Model, Study, Header, WriteRecord } from './core-model.js'
import type { failureClock } from './faults.js'

export type FaultState = ReturnType<ReturnType<typeof failureClock>>
export interface ResearchIntent {
  nonce: number
  intentHash: string
  batchHash: string
  transport: Transport
  eventIds: string[]
  prepared: number
  upper: bigint
  gas: bigint
  gasLimit: bigint
  tip: bigint
  rpcDue: number
  rpcAcceptedAt: number | null
  acknowledgedAt: number | null
  includedBlock: number | null
  includedAt: number | null
  includedHash: string | null
  inclusionObserved: boolean
  actual: bigint | null
  finalized: number | null
  unknown: boolean
  orphaned: number
  // A fixture may exercise paid reverts. Normal W6/W7 never invent a revert.
  outcome: 'SUCCESS' | 'REVERT'
}
type Prepare = Pick<ResearchIntent, 'batchHash' | 'transport' | 'eventIds' | 'prepared' | 'upper' | 'gas' | 'gasLimit' | 'tip'> & { outcome?: 'SUCCESS' | 'REVERT' }
export interface SenderCallbacks {
  accepted(tx: ResearchIntent, at: number): void
  included(tx: ResearchIntent, at: number): void
  finalized(tx: ResearchIntent, at: number): void
  orphaned(tx: ResearchIntent, at: number): void
}
export class ResearchSender {
  readonly intents: ResearchIntent[] = []
  private readonly canonical = new Map<number, Header>()
  private chainHead: Header | null = null
  private canonicalNonce = 0
  private fork = 0
  finalized = 0n
  reserved = 0n
  provisional = 0n
  observed: Header | null = null
  constructor(readonly plan: Study, readonly model: Model, private readonly write: WriteRecord, private readonly callbacks: SenderCallbacks) {}
  get busy() { return this.intents.some((tx) => tx.finalized === null && !tx.inclusionObserved) }
  get nextRpcAt() { return Math.min(Infinity, ...this.intents.filter((t) => t.finalized === null && !t.inclusionObserved).map((t) => t.rpcDue)) }
  get funds() {
    return { balance: BigInt(this.plan.resources.startingBalanceWei) - this.finalized - this.provisional,
      totalBudget: BigInt(this.plan.resources.totalBudgetWei), finalizedDebits: this.finalized, activeUpperReservations: this.reserved }
  }
  quote(h: Header) {
    return { executionPrice: BigInt(h.baseFeePerGas) + BigInt(h.priorityFeeWei),
      maxFeePerGas: BigInt(this.plan.resources.maxFeePerGasWei), blobBaseFee: BigInt(h.blobBaseFeeWei),
      maxFeePerBlobGas: BigInt(this.plan.resources.maxFeePerBlobGasWei), networkGasCap: BigInt(h.gasLimit), blobGasPerBlob: BigInt(this.plan.fees.gasPerBlob) }
  }
  prepare(input: Prepare) {
    if (this.busy || input.upper > this.funds.balance || this.reserved + this.finalized + input.upper > this.funds.totalBudget)
      throw Error('INVALID_RESEARCH_RESERVATION')
    const nonce = this.intents.length
    const tx: ResearchIntent = { ...input, outcome: input.outcome ?? 'SUCCESS', nonce,
      intentHash: '0x' + digest([nonce, input.batchHash, input.transport, input.gasLimit, input.tip].join('/')),
      rpcDue: input.prepared + this.model.rpcAcceptanceDelayMs,
      rpcAcceptedAt: null, acknowledgedAt: null, includedBlock: null, includedAt: null,
      includedHash: null, inclusionObserved: false, actual: null, finalized: null, unknown: false, orphaned: 0 }
    this.reserved += tx.upper
    this.intents.push(tx)
    this.write('PREPARED', { at: tx.prepared, nonce, intentHash: tx.intentHash, batchHash: tx.batchHash,
      transport: tx.transport, eventIds: tx.eventIds, gasEstimate: tx.gas, gasLimit: tx.gasLimit,
      tipWei: tx.tip, upperWei: tx.upper, outcome: tx.outcome })
    return tx
  }
  rpc(at: number, faults: FaultState) {
    for (const tx of this.intents) {
      if (tx.finalized !== null || tx.inclusionObserved || tx.rpcDue !== at) continue
      tx.rpcDue = at + researchModel.rpcRetryMs
      if (!faults.rpcAvailable) {
        this.write('RPC_UNAVAILABLE', { at, nonce: tx.nonce, intentHash: tx.intentHash, executed: false })
        continue
      }
      const broadcastExecuted = tx.rpcAcceptedAt === null
      if (broadcastExecuted) {
        tx.rpcAcceptedAt = at
        this.write('RPC_EXECUTED', { at, nonce: tx.nonce, intentHash: tx.intentHash, batchHash: tx.batchHash })
      }
      if (faults.dropRpcReply) {
        tx.unknown = true
        this.write('RPC_UNKNOWN', { at, nonce: tx.nonce, intentHash: tx.intentHash, executed: true, freshIntent: false })
      } else {
        if (broadcastExecuted) {
          this.callbacks.accepted(tx, at)
          this.write('RPC_ACCEPTED', { at, nonce: tx.nonce, intentHash: tx.intentHash, responseObserved: true })
        }
        if (tx.acknowledgedAt === null) {
          tx.acknowledgedAt = at
          this.write(tx.unknown ? 'RPC_RECONCILED' : 'RPC_ACKNOWLEDGED', { at, nonce: tx.nonce, intentHash: tx.intentHash, via: 'same-intent-lookup' })
        }
        tx.unknown = false
        tx.rpcDue = Infinity
      }
    }
  }
  reorg(at: number, depth: number) {
    if (!this.chainHead || depth > Number(this.chainHead.number) + 1 || depth >= this.model.finalityLagBlocks)
      throw Error('INVALID_PREFINAL_REORG')
    const tip = Number(this.chainHead.number), first = tip - depth + 1
    this.fork++
    const removed: string[] = []
    for (let n = first; n <= tip; n++) {
      const old = this.canonical.get(n)
      if (!old) throw Error('MISSING_REORG_HEADER')
      removed.push(old.blockHash)
      const replacement = { ...old, parentHash: this.canonical.get(n - 1)?.blockHash ?? '0x' + '00'.repeat(32),
        blockHash: '0x' + digest(`research-empty-reorg/${this.fork}/${old.blockHash}`) }
      this.canonical.set(n, replacement)
    }
    this.chainHead = this.canonical.get(tip)!
    for (const tx of this.intents) {
      if (tx.includedBlock === null || tx.includedBlock < first) continue
      if (tx.finalized !== null) throw Error('FINALIZED_REORG_FORBIDDEN')
      this.write('ORPHANED', { at, nonce: tx.nonce, intentHash: tx.intentHash,
        includedBlock: tx.includedBlock, blockHash: tx.includedHash, rollbackWei: tx.actual })
      this.provisional -= tx.actual!
      this.canonicalNonce = Math.min(this.canonicalNonce, tx.nonce)
      tx.includedBlock = null; tx.includedAt = null; tx.includedHash = null
      tx.inclusionObserved = false; tx.actual = null; tx.unknown = true; tx.orphaned++
      // The original signed intent is reaccepted, never replaced with a new nonce.
      tx.rpcAcceptedAt = null; tx.acknowledgedAt = null; tx.rpcDue = at + researchModel.rpcRetryMs
      this.callbacks.orphaned(tx, at)
    }
    this.observed = null
    this.write('REORG', { at, depth, firstBlock: first, tipBlock: tip, removed, replacementHead: this.chainHead.blockHash, fork: this.fork })
  }
  header(raw: Header, at: number, faults: FaultState) {
    const n = Number(raw.number)
    const h = this.fork ? { ...raw, parentHash: this.chainHead?.blockHash ?? raw.parentHash,
      blockHash: '0x' + digest(`research-fork/${this.fork}/${this.chainHead?.blockHash}/${raw.blockHash}`) } : raw
    this.canonical.set(n, h); this.chainHead = h
    let gasLeft = BigInt(h.gasLimit) - BigInt(h.gasUsed)
    let blobLeft = BigInt(this.plan.fees.maxBlobs * this.plan.fees.gasPerBlob) - BigInt(h.blobGasUsed)
    const cap = BigInt(this.plan.resources.maxFeePerGasWei), base = BigInt(h.baseFeePerGas), blobFee = BigInt(h.blobBaseFeeWei)
    for (const tx of this.intents) {
      if (tx.nonce !== this.canonicalNonce || tx.includedBlock !== null || tx.rpcAcceptedAt === null || tx.rpcAcceptedAt >= n * this.plan.fees.slotMs) continue
      if (base > cap || tx.gasLimit > gasLeft || (tx.transport === 'BLOB' && (blobFee > BigInt(this.plan.resources.maxFeePerBlobGasWei) || blobLeft < BigInt(this.plan.fees.gasPerBlob)))) break
      const executionPrice = base + tx.tip > cap ? cap : base + tx.tip
      tx.actual = tx.gas * executionPrice + (tx.transport === 'BLOB' ? BigInt(this.plan.fees.gasPerBlob) * blobFee : 0n)
      if (tx.actual > tx.upper) throw Error('ACTUAL_EXCEEDS_RESEARCH_RESERVATION')
      tx.includedBlock = n; tx.includedAt = at; tx.includedHash = h.blockHash
      this.provisional += tx.actual; this.canonicalNonce++; gasLeft -= tx.gasLimit
      if (tx.transport === 'BLOB') blobLeft -= BigInt(this.plan.fees.gasPerBlob)
      this.write('CHAIN_INCLUDED', { at, nonce: tx.nonce, intentHash: tx.intentHash, block: h.number, blockHash: h.blockHash,
        transport: tx.transport, gasUsed: tx.gas, effectiveGasPrice: executionPrice,
        blobGasUsed: tx.transport === 'BLOB' ? this.plan.fees.gasPerBlob : 0, blobGasPrice: tx.transport === 'BLOB' ? blobFee : 0n,
        actualWei: tx.actual, outcome: tx.outcome })
    }
    if (!faults.rpcAvailable) {
      this.write('CHAIN_OBSERVATION_UNAVAILABLE', { at, number: h.number })
      return null
    }
    this.observed = h
    for (const tx of this.intents) {
      if (tx.includedBlock === null || tx.finalized !== null) continue
      if (!tx.inclusionObserved) {
        tx.inclusionObserved = true; tx.rpcDue = Infinity
        if (tx.unknown) this.write('RPC_RECONCILED', { at, nonce: tx.nonce, intentHash: tx.intentHash, via: 'canonical-receipt' })
        tx.unknown = false; tx.acknowledgedAt ??= at
        this.callbacks.included(tx, at)
        this.write('INCLUSION_OBSERVED', { at, nonce: tx.nonce, includedAt: tx.includedAt, block: tx.includedBlock })
      }
      if (tx.includedBlock + this.model.finalityLagBlocks <= n) {
        tx.finalized = at; this.finalized += tx.actual!; this.provisional -= tx.actual!; this.reserved -= tx.upper
        this.write('FINALIZED', { at, nonce: tx.nonce, intentHash: tx.intentHash, includedBlock: tx.includedBlock,
          finalityBlock: n, finalityAnchor: h.blockHash, actualWei: tx.actual, outcome: tx.outcome })
        this.callbacks.finalized(tx, at)
      }
    }
    return h
  }
  outstanding() {
    return { unmined: this.intents.filter((t) => t.includedBlock === null).length,
      provisional: this.intents.filter((t) => t.includedBlock !== null && t.finalized === null).length,
      unknown: this.intents.filter((t) => t.unknown).length,
      orphanedOccurrences: this.intents.reduce((n, t) => n + t.orphaned, 0) }
  }
}
