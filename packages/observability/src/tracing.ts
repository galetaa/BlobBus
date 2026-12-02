import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { safeLog, traceOperations, type TraceOperation } from './logging.js'
import type { Environment, Service } from './metrics.js'

type Fields = Record<string, unknown>
export interface TraceSpan {
  traceId: string; spanId: string; parentSpanId?: string; operation: TraceOperation;
  started: number; fields: Fields; service: Service; environment: Environment;
  enabled: boolean; sink?: (line: string) => void;
}
const active = new AsyncLocalStorage<TraceSpan>()
function parent(value: unknown) {
  if (typeof value !== 'string') return undefined
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/.exec(value)
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return undefined
  return { traceId: match[1]!, spanId: match[2]! }
}
export function startSpan(service: Service, environment: Environment, operation: TraceOperation, options: { enabled?: boolean; sink?: (line: string) => void; parent?: unknown; fields?: Fields } = {}): TraceSpan {
  if (!traceOperations.includes(operation)) throw new Error('INVALID_TRACE_OPERATION')
  const inherited = options.parent === undefined ? active.getStore() : parent(options.parent)
  return { service, environment, operation, traceId: inherited?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'),
    ...(inherited ? { parentSpanId: inherited.spanId } : {}), started: performance.now(), fields: { ...options.fields }, enabled: options.enabled !== false,
    ...(options.sink ? { sink: options.sink } : {}) }
}
export function traceHeader(span: TraceSpan) { return '00-' + span.traceId + '-' + span.spanId + '-01' }
export function runInSpan<T>(span: TraceSpan, operation: () => T): T { return active.run(span, operation) }
export function annotateTrace(fields: Fields) {
  const span = active.getStore()
  if (!span) return
  // Only bounded identifiers enter memory; headers, payloads and arbitrary error
  // strings are neither retained here nor accepted by the structured log sink.
  for (const key of ['request_id', 'event_id', 'tx_hash', 'app_id', 'attempt_id', 'batch_id', 'delivery_id', 'operation_id']) {
    const value = fields[key]
    if (typeof value === 'string' && value.length <= 66) span.fields[key] = value
  }
}
export function finishSpan(span: TraceSpan, failed = false, fields: Fields = {}) {
  if (span.enabled) safeLog(span.service, span.environment, failed ? 'warn' : 'info', 'span', {
    ...span.fields, ...fields, trace_id: span.traceId, span_id: span.spanId, parent_span_id: span.parentSpanId,
    operation: span.operation, state: failed ? 'FAILED' : 'SUCCEEDED', duration_seconds: Math.max(0, performance.now() - span.started) / 1000,
  }, span.sink)
}
export async function inSpan<T>(span: TraceSpan, operation: () => Promise<T>): Promise<T> {
  try { const result = await runInSpan(span, operation); finishSpan(span); return result }
  catch (error) { finishSpan(span, true); throw error }
}
export function childSpan<T>(operation: TraceOperation, fields: Fields, work: () => Promise<T>): Promise<T> {
  const context = active.getStore()
  return context ? inSpan(startSpan(context.service, context.environment, operation, { enabled: context.enabled, ...(context.sink ? { sink: context.sink } : {}), fields }), work) : work()
}
/** The same transport, URL, body, timeout and retry policy are retained. Only
 * bounded W3C correlation is added; a failed call is never retried by tracing. */
export async function tracedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const context = active.getStore()
  if (!context) return globalThis.fetch(input, init)
  const span = startSpan(context.service, context.environment, 'http.client', { enabled: context.enabled, ...(context.sink ? { sink: context.sink } : {}) })
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  headers.set('traceparent', traceHeader(span))
  try {
    const response = await runInSpan(span, () => globalThis.fetch(input, { ...init, headers }))
    finishSpan(span, response.status >= 500, { status_code: response.status })
    return response
  } catch (error) { finishSpan(span, true); throw error }
}
