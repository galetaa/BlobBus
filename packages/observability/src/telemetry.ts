import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { performance } from 'node:perf_hooks'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AlertEngine, type AlertInput } from './alerts.js'
import { MetricsRegistry, environments, type Environment, type Service } from './metrics.js'
import { safeLog } from './logging.js'
import { recoveryObservation } from './recovery.js'
import { availableParallelism } from 'node:os'
import { startSpan, inSpan, runInSpan, finishSpan, type TraceSpan } from './tracing.js'
import type { TraceOperation } from './logging.js'

export interface TelemetryOptions {
  token?: string
  environment: Environment
  logs?: boolean
  sink?: (line: string) => void
  collect?: (registry: MetricsRegistry) => Promise<AlertInput | void>
  minCollectionIntervalMs?: number
}
function secret(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || (s.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && s.uid !== process.getuid()) || s.size < 32 || s.size > 129) throw new Error('INVALID_METRICS_CREDENTIAL_FILE')
    const bytes = Buffer.alloc(130)
    const size = readSync(fd, bytes, 0, bytes.length, 0)
    if (size > 129) throw new Error('INVALID_METRICS_CREDENTIAL_FILE')
    const key = bytes.subarray(0, size).toString('utf8').trim()
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(key)) throw new Error('INVALID_METRICS_CREDENTIAL_FILE')
    return key
  } finally { closeSync(fd) }
}
export function telemetryFromEnvironment(service: Service, collect?: TelemetryOptions['collect']) {
  const tokenFile = process.env.BB_METRICS_TOKEN_FILE
  const environment = process.env.BB_METRICS_ENVIRONMENT ?? 'unconfigured'
  if (!(environments as readonly string[]).includes(environment) || (tokenFile && environment === 'unconfigured')) throw new Error('INVALID_METRICS_ENVIRONMENT')
  return new ServiceTelemetry(service, {
    environment: environment as Environment,
    ...(tokenFile ? { token: secret(tokenFile) } : {}),
    ...(collect ? { collect } : {}),
    logs: process.env.BB_STRUCTURED_LOGS !== '0',
  })
}
export class ServiceTelemetry {
  readonly registry: MetricsRegistry
  readonly alerts: AlertEngine
  private inFlight: Promise<void> | undefined
  private completedAt: number | undefined
  private startedAt = -Infinity
  private collectionSucceeded = false
  private cpu = process.cpuUsage()
  private cpuAt = performance.now()
  constructor(readonly service: Service, private readonly options: TelemetryOptions) {
    if (options.token !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(options.token)) throw new Error('INVALID_METRICS_CREDENTIAL')
    if (options.minCollectionIntervalMs !== undefined && (!Number.isFinite(options.minCollectionIntervalMs) || options.minCollectionIntervalMs < 0 || options.minCollectionIntervalMs > 60000)) throw new Error('INVALID_METRICS_INTERVAL')
    this.registry = new MetricsRegistry(service, options.environment)
    this.alerts = new AlertEngine(this.registry, alert => {
      if (options.logs) safeLog(service, options.environment, alert.severity === 'critical' ? 'error' : 'warn', alert.state === 'firing' ? 'alert_firing' : 'alert_resolved', { code: alert.code }, options.sink)
    })
  }
  get enabled() { return this.options.token !== undefined }
  startSpan(operation: TraceOperation, fields: Record<string, unknown> = {}, parent?: unknown) {
    return startSpan(this.service, this.options.environment, operation, { enabled: this.options.logs === true, ...(this.options.sink ? { sink: this.options.sink } : {}), fields, ...(parent === undefined ? {} : { parent }) })
  }
  span<T>(operation: TraceOperation, fields: Record<string, unknown>, work: () => Promise<T>) { return inSpan(this.startSpan(operation, fields), work) }
  authorized(header: string | string[] | undefined) {
    if (!this.options.token || typeof header !== 'string' || header.length > 136 || !header.startsWith('Bearer ')) return false
    const supplied = Buffer.from(header.slice(7)), expected = Buffer.from(this.options.token)
    return supplied.length === expected.length && timingSafeEqual(supplied, expected)
  }
  async collect() {
    const interval = this.options.minCollectionIntervalMs ?? 5000
    if (!this.inFlight && performance.now() - this.startedAt >= interval) {
      this.startedAt = performance.now()
      this.inFlight = Promise.resolve().then(async () => {
        const signals = await this.options.collect?.(this.registry)
        const elapsed = performance.now() - this.cpuAt
        const used = process.cpuUsage(this.cpu)
        this.cpu = process.cpuUsage(); this.cpuAt = performance.now()
        if (elapsed > 0) this.registry.set('process_saturation_ratio', Math.min(1, (used.user + used.system) / (elapsed * 1000 * availableParallelism())), { state: 'CPU' })
        this.collectionSucceeded = true; this.completedAt = performance.now()
        this.registry.set('collection_success', 1)
        this.alerts.update({ ...signals, ...recoveryObservation(this.registry), dependencyAvailable: true })
      }).catch(() => {
        this.collectionSucceeded = false; this.registry.set('collection_success', 0)
        this.alerts.update({ dependencyAvailable: false })
      }).finally(() => { this.inFlight = undefined })
    }
    if (this.inFlight) {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([this.inFlight, new Promise<void>(resolve => { timer = setTimeout(() => { this.collectionSucceeded = false; this.registry.set('collection_success', 0); this.alerts.update({ dependencyAvailable: false }); resolve() }, 3000) })])
      } finally { clearTimeout(timer) }
    }
    if (this.completedAt !== undefined) this.registry.set('collection_age_seconds', Math.max(0, performance.now() - this.completedAt) / 1000)
    return this.collectionSucceeded
  }
  logResponse(requestId: string, status: number, duration: number, span?: TraceSpan) {
    if (this.options.logs) safeLog(this.service, this.options.environment, status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', 'http_response', { request_id: requestId, status_code: status, duration_seconds: duration, ...(span ? { trace_id: span.traceId, span_id: span.spanId } : {}) }, this.options.sink)
  }
  worker(state: string, seconds?: number) {
    if (seconds !== undefined) this.registry.observe('scheduler_tick_seconds', seconds)
    if (this.options.logs) safeLog(this.service, this.options.environment, 'info', 'worker_result', { state, ...(seconds === undefined ? {} : { duration_seconds: seconds }) }, this.options.sink)
  }
  failure() {
    this.registry.increment('rpc_errors_total', { reason_code: 'UNAVAILABLE' })
    if (this.options.logs) safeLog(this.service, this.options.environment, 'warn', 'dependency_failure', { code: 'UNAVAILABLE' }, this.options.sink)
  }
}
function monitoringPath(url: string) { return url.split('?', 1)[0] === '/metrics' }
export function instrumentHttp(app: FastifyInstance, telemetry: ServiceTelemetry) {
  const starts = new WeakMap<FastifyRequest, number>()
  const spans = new WeakMap<FastifyRequest, TraceSpan>()
  app.addHook('onRequest', (request, _reply, done) => {
    if (monitoringPath(request.url)) { done(); return }
    starts.set(request, performance.now())
    const span = telemetry.startSpan('http.server', { request_id: request.id }, request.headers.traceparent ?? null)
    spans.set(request, span); runInSpan(span, done)
  })
  app.addHook('onResponse', async (request, reply) => {
    const started = starts.get(request)
    if (started === undefined) return
    const seconds = Math.max(0, performance.now() - started) / 1000
    const status = reply.statusCode, state = status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : '2xx'
    telemetry.registry.increment('http_requests_total', { state })
    telemetry.registry.observe('http_request_duration_seconds', seconds)
    if (telemetry.service === 'publisher' && request.method === 'POST' && request.routeOptions.url === '/v1/events') {
      const outcome = status === 202 ? 'accepted' : status === 200 ? 'duplicate' : 'rejected'
      const reason = status === 202 ? 'ACCEPTED' : status === 200 ? 'DUPLICATE' : status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'DENIED' : status === 409 ? 'CONFLICT' : status === 429 ? 'LIMITED' : status >= 500 ? 'UNAVAILABLE' : status >= 400 ? 'INVALID' : 'OTHER'
      telemetry.registry.increment('admission_total', { outcome, reason_code: reason })
      telemetry.registry.observe('admission_duration_seconds', seconds)
    }
    const span = spans.get(request)
    telemetry.logResponse(request.id, status, seconds, span)
    if (span) finishSpan(span, status >= 500, { status_code: status })
  })
  // No token means no route at all. Credentials are accepted only in the header.
  if (telemetry.enabled) app.get('/metrics', async (request, reply) => {
    if (request.url !== '/metrics' || !telemetry.authorized(request.headers.authorization)) return reply.code(401).header('Cache-Control', 'no-store').send({ error: { code: 'METRICS_AUTHENTICATION_REQUIRED' } })
    const available = await telemetry.collect()
    return reply.code(available ? 200 : 503).header('Cache-Control', 'no-store').type('text/plain; version=0.0.4; charset=utf-8').send(telemetry.registry.render())
  })
}
/** Dedicated worker listener is strictly loopback and never trusts forwarded headers. */
export async function workerMetrics(telemetry: ServiceTelemetry): Promise<(() => Promise<void>)> {
  const rawPort = process.env.BB_WORKER_METRICS_PORT
  if (rawPort === undefined) return async () => {}
  if (!telemetry.enabled || !/^[0-9]{1,5}$/.test(rawPort) || Number(rawPort) > 65535) throw new Error('INVALID_WORKER_METRICS_CONFIGURATION')
  const server: Server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
    void (async () => {
      response.setHeader('Cache-Control', 'no-store')
      if (request.method !== 'GET' || request.url !== '/metrics') { response.writeHead(404); response.end(); return }
      if (!telemetry.authorized(request.headers.authorization)) { response.writeHead(401); response.end(); return }
      const ok = await telemetry.collect()
      response.writeHead(ok ? 200 : 503, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }); response.end(telemetry.registry.render())
    })().catch(() => { if (!response.headersSent) response.writeHead(503); response.end() })
  })
  server.requestTimeout = 5000; server.headersTimeout = 5000
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(Number(rawPort), '127.0.0.1', () => { server.removeListener('error', reject); resolve() }) })
  return () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()) })
}
