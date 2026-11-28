export type Transport = 'CALLDATA' | 'BLOB'
export interface GasEstimate {
  readonly gasEstimate: bigint
  readonly gasLimit: bigint
}
export interface FeeQuote {
  readonly executionPrice: bigint
  readonly maxFeePerGas: bigint
  readonly blobBaseFee: bigint
  readonly maxFeePerBlobGas: bigint
  readonly networkGasCap: bigint
  readonly blobGasPerBlob: bigint
}
export interface Funds {
  readonly balance: bigint
  readonly totalBudget: bigint
  readonly finalizedDebits: bigint
  readonly activeUpperReservations: bigint
  readonly runRemaining?: bigint
}
export type InfeasibleReason =
  | 'ESTIMATE_UNAVAILABLE'
  | 'GAS_CAP'
  | 'FEE_CAP'
  | 'BUDGET_EXHAUSTED'
  | 'INSUFFICIENT_BALANCE'
export type TransportPrice =
  | {
      readonly feasible: false
      readonly transport: Transport
      readonly reason: InfeasibleReason
    }
  | {
      readonly feasible: true
      readonly transport: Transport
      readonly estimatedWei: bigint
      readonly upperWei: bigint
    }

function checkUnsigned(values: readonly bigint[]) {
  if (values.some((v) => typeof v !== 'bigint' || v < 0n || v >= 1n << 256n))
    throw new RangeError('INVALID_COST_INPUT')
}
export function priceTransports(
  quote: FeeQuote,
  funds: Funds,
  calldata: GasEstimate | null,
  blob: GasEstimate | null,
  requiredTransport?: Transport,
) {
  checkUnsigned([
    quote.executionPrice,
    quote.maxFeePerGas,
    quote.blobBaseFee,
    quote.maxFeePerBlobGas,
    quote.networkGasCap,
    quote.blobGasPerBlob,
    funds.balance,
    funds.totalBudget,
    funds.finalizedDebits,
    funds.activeUpperReservations,
    funds.runRemaining ?? 0n,
  ])
  function price(
    transport: Transport,
    gas: GasEstimate | null,
  ): TransportPrice {
    const reject = (reason: InfeasibleReason) =>
      ({ feasible: false, transport, reason }) as const
    if (!gas) return reject('ESTIMATE_UNAVAILABLE')
    checkUnsigned([gas.gasEstimate, gas.gasLimit])
    if (
      gas.gasEstimate === 0n ||
      gas.gasEstimate > gas.gasLimit ||
      gas.gasLimit > quote.networkGasCap
    )
      return reject('GAS_CAP')
    const isBlob = transport === 'BLOB'
    if (isBlob && quote.blobGasPerBlob === 0n)
      return reject('ESTIMATE_UNAVAILABLE')
    if (
      quote.executionPrice > quote.maxFeePerGas ||
      (isBlob && quote.blobBaseFee > quote.maxFeePerBlobGas)
    )
      return reject('FEE_CAP')
    const blobGas = isBlob ? quote.blobGasPerBlob : 0n
    const estimatedWei =
      gas.gasEstimate * quote.executionPrice + blobGas * quote.blobBaseFee
    const upperWei =
      gas.gasLimit * quote.maxFeePerGas + blobGas * quote.maxFeePerBlobGas
    if (
      funds.finalizedDebits + funds.activeUpperReservations + upperWei >
        funds.totalBudget ||
      (funds.runRemaining !== undefined && upperWei > funds.runRemaining)
    )
      return reject('BUDGET_EXHAUSTED')
    if (upperWei > funds.balance) return reject('INSUFFICIENT_BALANCE')
    return { feasible: true, transport, estimatedWei, upperWei }
  }
  const cal = price('CALLDATA', calldata),
    bl = price('BLOB', blob)
  const cheapest =
    cal.feasible && (!bl.feasible || cal.estimatedWei <= bl.estimatedWei)
      ? cal
      : bl.feasible
        ? bl
        : null
  const candidate =
    requiredTransport === 'CALLDATA'
      ? cal
      : requiredTransport === 'BLOB'
        ? bl
        : cheapest
  return {
    calldata: cal,
    blob: bl,
    selected: candidate?.feasible ? candidate : null,
  }
}
