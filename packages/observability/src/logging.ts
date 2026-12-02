import { randomUUID } from 'node:crypto'
import { environments, services, reasonCodes, metricStates, type Environment, type Service } from './metrics.js'
export type LogLevel = 'info' | 'warn' | 'error'
export const traceOperations = ['http.server', 'http.client', 'admission', 'scheduler.tick', 'attempt.submit', 'reader.scan', 'publication.retrieve', 'delivery.tick', 'delivery.commit', 'delivery.ack', 'producer.dispatch', 'archive.write', 'archive.export', 'recovery.verify'] as const
export type TraceOperation = (typeof traceOperations)[number]
export type LogEvent = 'http_response' | 'worker_result' | 'dependency_failure' | 'alert_firing' | 'alert_resolved' | 'recovery_verified' | 'shutdown' | 'span'
/** Allowlisting prevents an Error, URL, request body, cookie or DSN from entering logs. */
export function safeLog(service: Service, environment: Environment, level: LogLevel, event: LogEvent, fields: Record<string, unknown> = {}, sink: (line: string) => void = line => process.stderr.write(line + '\n')) {
  if (!services.includes(service) || !environments.includes(environment) || !['info', 'warn', 'error'].includes(level) || !['http_response', 'worker_result', 'dependency_failure', 'alert_firing', 'alert_resolved', 'recovery_verified', 'shutdown', 'span'].includes(event)) throw new Error('INVALID_LOG_CONTEXT')
  const clean: Record<string, unknown> = { time: new Date().toISOString(), level, service, environment, event }
  for (const key of ['request_id', 'trace_id', 'event_id', 'tx_hash', 'app_id', 'attempt_id', 'batch_id', 'delivery_id', 'operation_id']) {
    const value = fields[key]
    if (typeof value === 'string' && /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f-]{27}|0x[0-9a-f]{64})$/i.test(value)) clean[key] = value
  }
  for (const key of ['span_id', 'parent_span_id']) if (typeof fields[key] === 'string' && /^[0-9a-f]{16}$/.test(fields[key])) clean[key] = fields[key]
  if (typeof fields.operation === 'string' && (traceOperations as readonly string[]).includes(fields.operation)) clean.operation = fields.operation
  for (const key of ['status_code', 'duration_seconds', 'count']) {
    const value = fields[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) clean[key] = value
  }
  for (const key of ['code', 'state']) {
    const value = fields[key]
    // Values are additionally supplied from closed application/alert enums, never exception text.
    if (typeof value === 'string' && (key === 'code' ? (reasonCodes as readonly string[]).includes(value) : [...metricStates, 'SUCCEEDED', 'FAILED'].includes(value))) clean[key] = value
  }
  if (!clean.trace_id && clean.request_id) clean.trace_id = clean.request_id
  if (!clean.trace_id) clean.trace_id = randomUUID()
  const line = JSON.stringify(clean)
  try { sink(line) } catch {
    // A synchronous logging failure cannot change a completed transaction,
    // mask its original exception, or make an instrumentation wrapper retry it.
  }
}
