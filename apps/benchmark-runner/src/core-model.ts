import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { type RegistryBatch } from '@blobbus/chain'
import type { Transport } from '@blobbus/scheduler/cost'
import type { VerifiedRecord } from '@blobbus/protocol'
import { digest, type study } from './plan.js'
import { pragueInput } from './gas.js'

export type Study = ReturnType<typeof study>
export type Header = ReturnType<Study['trace']>[number]
export type WriteRecord = (type: string, record: object) => void
const positive = z.number().int().positive()
const modelSchema = z.strictObject({
  version: z.literal('bb1-core-sender-v1'),
  series: z.literal('SIMULATED_EXOGENOUS'),
  fork: z.literal('Prague/Electra'),
  schedulerTickMs: positive,
  admissionCommitDelayMs: positive,
  rpcAcceptanceDelayMs: positive,
  finalityLagBlocks: positive,
  gasMarginBps: positive,
  maxRetriesPerEvent: positive,
  retryBaseMs: positive,
  retryCapMs: positive,
  inclusion: z.string(),
  sender: z.string(),
  producer: z.string(),
  observations: z.string(),
  horizon: z.string(),
})
export function coreModel() {
  const bytes = readFileSync(
    new URL('../protocol/core-replay.json', import.meta.url),
  )
  if (
    digest(bytes) !==
    'a948f1cb005083a025a6192d6bd2d6ce9a8d4ee49e054988c871e383d9111f84'
  )
    throw Error('CORE_MODEL_CHANGED')
  return {
    ...modelSchema.parse(JSON.parse(bytes.toString())),
    sha256: digest(bytes),
  }
}
export type Model = ReturnType<typeof coreModel>
export function modeledGas(
  batch: RegistryBatch,
  blobExecutionGas: bigint,
  marginBps: number,
) {
  const cal = pragueInput(batch.calldata),
    blob = pragueInput(batch.blobCalldata)
  const estimate = (used: bigint) => ({
    gasEstimate: used,
    gasLimit: (used * BigInt(marginBps) + 9999n) / 10000n,
  })
  return {
    CALLDATA: estimate(cal.floor),
    BLOB: estimate(
      blob.intrinsic + blobExecutionGas > blob.floor
        ? blob.intrinsic + blobExecutionGas
        : blob.floor,
    ),
  }
}
export interface SimEvent {
  id: VerifiedRecord['eventId']
  producer: VerifiedRecord['record']['producer']
  lane: VerifiedRecord['laneId']
  sequence: bigint
  parent: VerifiedRecord['record']['previousEventId']
  serviceClass: number
  payloadBytes: number
  marginalBytes: number
  offered: number
  cohort: 'warmup' | 'steady'
  accepted: number | null
  deadline: number | null
  rpc: number | null
  included: number | null
  finalized: number | null
  retries: number
  lastRefusal: string | null
}
export interface SimAttempt {
  nonce: number
  batchHash: string
  transport: Transport
  eventIds: string[]
  prepared: number
  rpcAt: number
  upper: bigint
  gas: bigint
  gasLimit: bigint
  tip: bigint
  includedBlock: number | null
  actual: bigint | null
}
export class ModeledSender {
  private open: SimAttempt | null = null
  private readonly mined: SimAttempt[] = []
  private next = 0
  finalized = 0n
  reserved = 0n
  provisional = 0n
  observed: Header | null = null
  constructor(
    readonly plan: Study,
    readonly model: Model,
  ) {}
  get busy() {
    return this.open !== null
  }
  get funds() {
    return {
      balance:
        BigInt(this.plan.resources.startingBalanceWei) -
        this.finalized -
        this.provisional,
      totalBudget: BigInt(this.plan.resources.totalBudgetWei),
      finalizedDebits: this.finalized,
      activeUpperReservations: this.reserved,
    }
  }
  quote(h: Header) {
    return {
      executionPrice: BigInt(h.baseFeePerGas) + BigInt(h.priorityFeeWei),
      maxFeePerGas: BigInt(this.plan.resources.maxFeePerGasWei),
      blobBaseFee: BigInt(h.blobBaseFeeWei),
      maxFeePerBlobGas: BigInt(this.plan.resources.maxFeePerBlobGasWei),
      networkGasCap: BigInt(h.gasLimit),
      blobGasPerBlob: BigInt(this.plan.fees.gasPerBlob),
    }
  }
  prepare(
    input: Omit<SimAttempt, 'nonce' | 'rpcAt' | 'includedBlock' | 'actual'>,
  ) {
    if (
      this.open ||
      input.upper > this.funds.balance ||
      this.reserved + this.finalized + input.upper > this.funds.totalBudget
    )
      throw Error('INVALID_MODELED_RESERVATION')
    this.open = {
      ...input,
      nonce: this.next++,
      rpcAt: input.prepared + this.model.rpcAcceptanceDelayMs,
      includedBlock: null,
      actual: null,
    }
    this.reserved += input.upper
    return this.open
  }
  observe(
    h: Header,
    onIncluded: (tx: SimAttempt) => void,
    onFinal: (tx: SimAttempt) => void,
  ) {
    if (this.observed && h.parentHash !== this.observed.blockHash)
      throw Error('FEE_TRACE_DISCONTINUITY')
    this.observed = h
    const n = Number(h.number),
      slotAt = n * this.plan.fees.slotMs
    const tx = this.open
    const cap = BigInt(this.plan.resources.maxFeePerGasWei),
      base = BigInt(h.baseFeePerGas),
      blobPrice = BigInt(h.blobBaseFeeWei)
    if (
      tx &&
      tx.rpcAt < slotAt &&
      base <= cap &&
      tx.gasLimit <= BigInt(h.gasLimit) - BigInt(h.gasUsed) &&
      (tx.transport === 'CALLDATA' ||
        (blobPrice <= BigInt(this.plan.resources.maxFeePerBlobGasWei) &&
          BigInt(h.blobGasUsed) + BigInt(this.plan.fees.gasPerBlob) <=
            BigInt(this.plan.fees.maxBlobs * this.plan.fees.gasPerBlob)))
    ) {
      tx.includedBlock = n
      tx.actual =
        tx.gas * (base + tx.tip > cap ? cap : base + tx.tip) +
        (tx.transport === 'BLOB'
          ? BigInt(this.plan.fees.gasPerBlob) * blobPrice
          : 0n)
      if (tx.actual > tx.upper) throw Error('ACTUAL_EXCEEDS_RESERVED')
      this.provisional += tx.actual
      this.open = null
      this.mined.push(tx)
      onIncluded(tx)
    }
    while (
      this.mined.length &&
      this.mined[0]!.includedBlock! + this.model.finalityLagBlocks <= n
    ) {
      const settled = this.mined.shift()!
      this.reserved -= settled.upper
      this.finalized += settled.actual!
      this.provisional -= settled.actual!
      onFinal(settled)
    }
  }
  outstanding() {
    return { unmined: this.open ? 1 : 0, provisional: this.mined.length }
  }
}
