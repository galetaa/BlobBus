import { createHash } from 'node:crypto'

export interface FeeDesign {
  source: string
  fork: string
  slotMs: number
  observedDelayMs: number
  startTimestampS: number
  gasLimit: number
  targetGas: number
  targetBlobs: number
  maxBlobs: number
  gasPerBlob: number
  blobUpdateFraction: number
  priorityWei: string
  profiles: {
    id: string
    initialBaseWei: string
    initialExcessBlobGas: string
    gasUsedPercentCycle: number[]
    blobsUsedCycle: number[]
  }[]
}

function executionBaseFee(base: bigint, used: bigint, target: bigint) {
  if (used <= target) return base - (base * (target - used)) / target / 8n
  const increase = (base * (used - target)) / target / 8n
  return base + (increase > 0n ? increase : 1n)
}

function blobBaseFee(excess: bigint, fraction: bigint) {
  let term = fraction
  let sum = 0n
  for (let i = 1n; term > 0n; i++) {
    sum += term
    term = (term * excess) / (fraction * i)
  }
  return sum / fraction
}

// A synthetic content hash identifies a modeled header. These traces never use
// an RPC block hash or imply that a modeled receipt was observed on chain.
export function feeTrace(
  design: FeeDesign,
  profile: FeeDesign['profiles'][number],
  horizonMs: number,
) {
  let base = BigInt(profile.initialBaseWei)
  let excess = BigInt(profile.initialExcessBlobGas)
  let parentHash = '0x' + '00'.repeat(32)
  let genesis = ''
  const points = []
  for (let number = 0; number * design.slotMs <= horizonMs; number++) {
    const gasUsed =
      (design.gasLimit *
        profile.gasUsedPercentCycle[
          number % profile.gasUsedPercentCycle.length
        ]!) /
      100
    const blobs =
      profile.blobsUsedCycle[number % profile.blobsUsedCycle.length]!
    const blobGasUsed = BigInt(blobs * design.gasPerBlob)
    const header = {
      number: String(number),
      parentHash,
      timestampS: String(
        design.startTimestampS + (number * design.slotMs) / 1000,
      ),
      gasLimit: String(design.gasLimit),
      gasUsed: String(gasUsed),
      baseFeePerGas: String(base),
      blobGasUsed: String(blobGasUsed),
      excessBlobGas: String(excess),
    }
    const blockHash =
      '0x' +
      createHash('sha256')
        .update(
          JSON.stringify([design.source, design.fork, profile.id, header]),
        )
        .digest('hex')
    if (!number) genesis = blockHash
    points.push({
      source: design.source,
      fork: design.fork,
      chainId: '4311928',
      syntheticChain: 'bb1-study-' + profile.id,
      genesis,
      observedAtMs: number * design.slotMs + design.observedDelayMs,
      blockHash,
      ...header,
      blobBaseFeeWei: String(
        blobBaseFee(excess, BigInt(design.blobUpdateFraction)),
      ),
      priorityFeeWei: design.priorityWei,
    })
    parentHash = blockHash
    base = executionBaseFee(base, BigInt(gasUsed), BigInt(design.targetGas))
    const next =
      excess + blobGasUsed - BigInt(design.targetBlobs * design.gasPerBlob)
    excess = next > 0n ? next : 0n
  }
  return points
}
