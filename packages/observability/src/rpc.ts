import type { ServiceTelemetry } from './telemetry.js'
import type { HeadObservation } from './collectors.js'
import { annotateTrace } from './tracing.js'

type CallRpc = (method: string, params: unknown[]) => Promise<unknown>
const quantity = (value: unknown) => typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value) ? BigInt(value) : undefined
/** Observe existing calls only: monitoring cannot add an RPC, retry, or alter a response. */
export function observeRpc(telemetry: ServiceTelemetry, call: CallRpc) {
  let head: HeadObservation | undefined, height: bigint | undefined, feeHead: bigint | undefined
  function fees() {
    if (height !== undefined && feeHead !== undefined) {
      const age = Number(height > feeHead ? height - feeHead : 0n)
      telemetry.registry.set('fee_quote_age_heads', age)
      telemetry.alerts.update({ feeQuoteAgeHeads: age })
    }
  }
  const rpc: CallRpc = async (method, params) => {
    let value: unknown
    try {
      value = method === 'eth_sendRawTransaction' ? await telemetry.span('attempt.submit', {}, async () => {
        const result = await call(method, params)
        if (typeof result === 'string') annotateTrace({ tx_hash: result })
        return result
      }) : await call(method, params)
    } catch (error) { telemetry.failure(); throw error }
    if (method === 'eth_blockNumber') {
      const current = quantity(value)
      if (current !== undefined) height = current
    }
    if (method === 'eth_getBlockByNumber' && params[0] === 'latest' && value && typeof value === 'object') {
      const number = quantity((value as Record<string, unknown>).number), timestamp = quantity((value as Record<string, unknown>).timestamp)
      if (number !== undefined && timestamp !== undefined) { head = { number, timestamp }; height = number }
    }
    if (method === 'eth_feeHistory') {
      const number = quantity(params[1])
      const history = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
      const blobFees = history?.baseFeePerBlobGas
      // Production estimates request exactly one head. A successful transport
      // response alone is not a fresh quote: the estimator rejects missing,
      // malformed or mismatched fee history and monitoring must do so too.
      if (params[0] === '0x1' && number !== undefined &&
          quantity(history?.oldestBlock) === number && Array.isArray(blobFees) &&
          blobFees.length === 2 && blobFees.every(fee => quantity(fee) !== undefined)) feeHead = number
    }
    fees()
    return value
  }
  return { rpc, head: () => head }
}
