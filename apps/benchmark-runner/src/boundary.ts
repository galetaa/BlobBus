import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
  encodedBatchSize,
  deriveLaneId,
  domain,
  bytes32,
  uint256,
  address,
} from '@blobbus/protocol'
import { coldPredictor, type QueueHead } from '@blobbus/scheduler'
import { initialScore } from './amfs.js'
import { selectPreset, decidePreset, type Preset } from './presets.js'
import type { BoundaryScenario } from './workload.js'

interface PreloadedEnvelope {
  chainId: string
  registry: string
  appId: string
  producer: string
  producerEpoch: string
  streamId: string
  expectedEventId: string
  previousEventId: string
  sequence: string
  payload: string
}

// Verification has already compared each signed row with its independent
// regeneration. Keep at most one batch's possible prefix per producer in W8.
export class BoundaryCheck {
  private readonly lanes = new Map<
    string,
    { rows: QueueHead[]; count: number }
  >()
  append(e: PreloadedEnvelope) {
    let item = this.lanes.get(e.producer)
    if (!item) {
      item = { rows: [], count: 0 }
      this.lanes.set(e.producer, item)
    }
    item.count++
    if (item.rows.length === MAX_RECORDS) return
    const producer = address(e.producer)
    const laneId =
      item.rows[0]?.laneId ??
      deriveLaneId(domain(uint256(e.chainId), address(e.registry)), {
        appId: bytes32(e.appId),
        producer,
        producerEpoch: BigInt(e.producerEpoch),
        streamId: bytes32(e.streamId),
      })
    item.rows.push({
      eventId: bytes32(e.expectedEventId),
      previousEventId: bytes32(e.previousEventId),
      producer,
      laneId,
      sequence: BigInt(e.sequence),
      acceptedAtMs: 0,
      effectiveDeadlineMs: 60000,
      marginalBytes:
        encodedBatchSize([(e.payload.length - 2) / 2]) - BATCH_OVERHEAD_BYTES,
    })
  }
  finish(b: BoundaryScenario, presets: readonly Preset[]) {
    const lanes = [...this.lanes.values()]
    if (
      lanes.length !== b.producers ||
      lanes.some((v) => v.count !== b.perProducer)
    )
      throw Error('BOUNDARY_PRELOAD_SHAPE_MISMATCH')
    const context = {
      nowMs: 60000,
      guardMs: 2000,
      normalReservePercent: 20,
      prefixes: lanes.map((v) => v.rows),
      score: initialScore(),
      fair: { round: 0n, cursor: null, accounts: [] },
    }
    const synthetic = {
      nowMs: 60000,
      guardMs: 2000,
      highWatermark: true,
      quoteFresh: true,
      quote: {
        executionPrice: 1n,
        maxFeePerGas: 2n,
        blobBaseFee: 1n,
        maxFeePerBlobGas: 2n,
        networkGasCap: 10000000n,
        blobGasPerBlob: 131072n,
      },
      funds: {
        totalBudget: 0n,
        finalizedDebits: 0n,
        activeUpperReservations: 0n,
        balance: 100000000n,
      },
      calldata: { gasEstimate: 21000n, gasLimit: 22000n },
      blob: { gasEstimate: 21000n, gasLimit: 22000n },
    }
    const byPreset = presets.map((preset) => {
      const selection = selectPreset(preset, context),
        candidate = selection.candidate
      if (
        !candidate.records.length ||
        candidate.bytes > MAX_BATCH_BYTES ||
        candidate.records.length > MAX_RECORDS
      )
        throw Error('BOUNDARY_PACKING_FAILED')
      const stale = decidePreset(selection, coldPredictor(), {
        ...synthetic,
        quoteFresh: false,
      })
      const budget = decidePreset(selection, coldPredictor(), synthetic)
      if (
        stale.action !== 'BLOCKED' ||
        stale.reason !== 'STALE_QUOTE' ||
        budget.action !== 'BLOCKED' ||
        !('costs' in budget) ||
        budget.costs?.blob.feasible !== false ||
        budget.costs.blob.reason !== 'BUDGET_EXHAUSTED' ||
        budget.costs.calldata.feasible !== false ||
        budget.costs.calldata.reason !== 'BUDGET_EXHAUSTED'
      )
        throw Error('BOUNDARY_BLOCKING_FAILED')
      return {
        preset,
        records: candidate.records.length,
        bytes: candidate.bytes,
        stale: stale.reason,
        budget: 'BUDGET_EXHAUSTED',
      }
    })
    let countRejected = false
    try {
      encodedBatchSize(Array(MAX_RECORDS + 1).fill(0))
    } catch (e) {
      if (e instanceof RangeError && e.message === 'Invalid record count')
        countRejected = true
      else throw e
    }
    const minimumBytesAtCountCap = encodedBatchSize(Array(MAX_RECORDS).fill(0))
    if (!countRejected || minimumBytesAtCountCap <= MAX_BATCH_BYTES)
      throw Error('BOUNDARY_LIMITS_FAILED')
    return {
      producers: lanes.length,
      perProducer: b.perProducer,
      minimumBytesAtCountCap,
      countRejected,
      byPreset,
    }
  }
}
