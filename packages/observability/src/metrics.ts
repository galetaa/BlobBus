/** Prometheus 0.0.4 metrics with a closed vocabulary and an enforced series budget. */
export const services = ['publisher', 'reader', 'dashboard', 'demo-producer', 'demo-consumer', 'archive', 'ops', 'benchmark-runner'] as const
export type Service = (typeof services)[number]
export const environments = ['local-demo', 'local-full', 'ci', 'course-demo', 'testnet', 'prod-like', 'production', 'unconfigured'] as const
export type Environment = (typeof environments)[number]
type MetricType = 'counter' | 'gauge' | 'histogram'
const durationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60] as const
const delayBuckets = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800] as const
export const cloudOperationClasses = ['health', 'workspaces', 'profile_read', 'profile_write', 'views_read', 'views_write', 'notes_read', 'notes_write', 'membership_write', 'operation_read'] as const
const cloudPoolRoles = ['runtime', 'provision'] as const
export const alertCodes = ['FINALITY_CONFLICT', 'LANE_CONFLICT', 'UNKNOWN_NONCE', 'FEE_STALE', 'SCAN_STALLED', 'ARCHIVE_CORRUPT', 'ARCHIVE_UNAVAILABLE', 'GAP', 'BACKUP_OVERDUE', 'BACKUP_UNVERIFIED', 'BACKUP_FAILED', 'DEPENDENCY_UNAVAILABLE'] as const
const outcomes = ['accepted', 'duplicate', 'rejected', 'success', 'failure', 'unknown', 'available', 'unavailable', 'corrupt', 'retry', 'created'] as const
export const reasonCodes = ['ACCEPTED', 'DUPLICATE', 'INVALID', 'UNAUTHORIZED', 'DENIED', 'LIMITED', 'CONFLICT', 'UNAVAILABLE', 'OTHER', ...alertCodes] as const
export const metricStates = ['2xx', '3xx', '4xx', '5xx', 'QUEUED', 'RESERVED', 'DISPATCHED', 'SETTLED', 'BLOCKED', 'GAP', 'CONFLICT', 'HALT', 'PREPARED', 'SIGNED', 'SUBMITTING', 'SUBMITTED', 'UNKNOWN', 'INCLUDED', 'REVERTED', 'FINALIZED', 'REPLACED', 'CANCELLED', 'LEASED', 'RETRY', 'DLQ', 'APPLIED', 'firing', 'resolved', 'WAIT', 'IDLE', 'CPU', 'WORKER', 'DB_POOL'] as const
interface Definition { type: MetricType; help: string; labels?: Record<string, readonly string[]>; buckets?: readonly number[] }
const definitions = {
  admission_total: { type: 'counter', help: 'HTTP event-admission responses in this process; accepted means durable commit.', labels: { outcome: outcomes, reason_code: reasonCodes } },
  admission_duration_seconds: { type: 'histogram', help: 'Event admission request to completed HTTP response, including local dependencies.', buckets: durationBuckets },
  http_requests_total: { type: 'counter', help: 'Completed application HTTP responses, excluding monitoring scrapes.', labels: { state: metricStates } },
  http_request_duration_seconds: { type: 'histogram', help: 'Application request to completed response, excluding monitoring scrapes.', buckets: durationBuckets },
  cloud_requests_total: { type: 'counter', help: 'Completed cloud BFF HTTP responses by fixed operation class; retries are counted.', labels: { operation: cloudOperationClasses, state: ['2xx', '3xx', '4xx', '5xx'] } },
  cloud_request_duration_seconds: { type: 'histogram', help: 'Cloud BFF request to completed response, including authorization and SQL wait.', labels: { operation: cloudOperationClasses }, buckets: durationBuckets },
  cloud_errors_total: { type: 'counter', help: 'Cloud BFF HTTP errors by fixed operation and status class; no user or resource labels.', labels: { operation: cloudOperationClasses, state: ['4xx', '5xx'] } },
  cloud_conflicts_total: { type: 'counter', help: 'Cloud BFF HTTP 409 responses, including revision, idempotency and quota conflicts.', labels: { operation: cloudOperationClasses } },
  cloud_provisioning_failures_total: { type: 'counter', help: 'Failed calls to membership provisioning after BFF authorization and rate checks.', labels: { state: ['4xx', '5xx'] } },
  cloud_pool_acquire_duration_seconds: { type: 'histogram', help: 'Time waiting for cloud pool acquisition, including connection establishment, for successes and failures.', labels: { pool_role: cloudPoolRoles }, buckets: durationBuckets },
  cloud_pool_acquire_failures_total: { type: 'counter', help: 'Failed cloud pool acquisitions, excluding SQL errors after acquisition.', labels: { pool_role: cloudPoolRoles } },
  cloud_pool_waiting: { type: 'gauge', help: 'Clients queued for a cloud connection at the latest transaction boundary observation.', labels: { pool_role: cloudPoolRoles } },
  cloud_last_successful_commit_timestamp_seconds: { type: 'gauge', help: 'Last acknowledged cloud SQL COMMIT in this process, including read-only transactions; absent until observed.', labels: { pool_role: cloudPoolRoles } },
  job_drafts: { type: 'gauge', help: 'Current producer database draft rows for its configured application, including published immutable snapshots.', labels: { state: ['DRAFT', 'PUBLISHED'] } },
  job_draft_command_failures_total: { type: 'counter', help: 'Completed failed JobDraft HTTP commands in this process; repeated attempts remain counted.', labels: { operation: ['create', 'update', 'delete', 'publish'], reason_code: reasonCodes } },
  queue_events: { type: 'gauge', help: 'Durable outstanding event rows in this publisher context.', labels: { state: metricStates } },
  queue_bytes: { type: 'gauge', help: 'Encoded admission bytes of durable outstanding events; batch header excluded.', labels: { state: metricStates } },
  oldest_accepted_age_seconds: { type: 'gauge', help: 'Age of the oldest queued event in each service class.', labels: { service_class: ['1', '2', '3'] } },
  scheduler_tick_seconds: { type: 'histogram', help: 'Full production dispatch tick, including local database and network calls.', buckets: durationBuckets },
  scheduler_scanned_rows: { type: 'gauge', help: 'Actual metadata rows inspected by the latest observed scheduler tick.' },
  scheduler_candidate_events: { type: 'gauge', help: 'Candidate events in the latest observed scheduler tick.' },
  attempts_total: { type: 'counter', help: 'Durable network send observations; repeated paid/send attempts remain counted.', labels: { outcome: outcomes } },
  unknown_attempts: { type: 'gauge', help: 'Durable transaction attempts currently in UNKNOWN.' },
  unknown_oldest_age_seconds: { type: 'gauge', help: 'Age of the earliest unresolved send observation; absent when unobserved.' },
  dispatch_delay_seconds: { type: 'histogram', help: 'First observed successful RPC acceptance minus durable acceptedAt per logical event.', buckets: delayBuckets },
  deadline_miss_total: { type: 'counter', help: 'First successful RPC dispatches later than their persisted deadline.' },
  dispatch_eligible_total: { type: 'counter', help: 'Logical events with an observed first successful RPC acceptance; denominator for deadline misses.' },
  chain_scan_lag_blocks: { type: 'gauge', help: 'Observed canonical head minus indexed scan height; absent without an observed head.' },
  finality_lag_seconds: { type: 'gauge', help: 'Timestamp difference between observed canonical head and finalized anchor.' },
  archive_fetch_total: { type: 'counter', help: 'Observed retrieval attempts by bounded outcome.', labels: { outcome: outcomes } },
  archive_fetch_seconds: { type: 'histogram', help: 'Independent publication retrieval/verification call duration.', buckets: durationBuckets },
  blocked_lanes: { type: 'gauge', help: 'Reader lanes blocked by an observed gap or authentic conflict.', labels: { state: metricStates } },
  delivery_retry_total: { type: 'counter', help: 'Durable delivery failures recorded by the reader.' },
  dlq_events: { type: 'gauge', help: 'Current durable deliveries in DLQ.' },
  rpc_errors_total: { type: 'counter', help: 'Observed failed network operations; no endpoint or exception labels.', labels: { reason_code: reasonCodes } },
  fee_quote_age_heads: { type: 'gauge', help: 'Observed heads since the quote; absent when no quote observation is available.' },
  backup_age_seconds: { type: 'gauge', help: 'Age of the last cryptographically verified backup; absent when unknown.' },
  backup_verified: { type: 'gauge', help: 'Whether a verified backup timestamp was supplied by the recovery workflow.' },
  restore_verify_total: { type: 'counter', help: 'Completed restore-verification operations.', labels: { outcome: outcomes } },
  process_saturation_ratio: { type: 'gauge', help: 'Observed utilization ratio for a bounded resource.', labels: { state: metricStates } },
  process_start_time_seconds: { type: 'gauge', help: 'Process start timestamp; counters can reset after process replacement.' },
  collection_success: { type: 'gauge', help: 'One only when the latest durable-state collection completed.' },
  collection_age_seconds: { type: 'gauge', help: 'Time since the most recent successful durable-state collection.' },
  alert_state: { type: 'gauge', help: 'Current alert state; actions are described by the operational runbooks.', labels: { reason_code: alertCodes } },
} satisfies Record<string, Definition>
export type MetricName = keyof typeof definitions
export const metricDefinitions: Readonly<Record<MetricName, Definition>> = definitions
interface Sample { labels: Record<string, string>; value: number; count: number; buckets: number[] }
function numeric(value: number) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError('INVALID_METRIC_VALUE')
  return value
}
function escaped(value: string) { return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"') }
export class MetricsRegistry {
  private readonly series = new Map<MetricName, Map<string, Sample>>()
  private count = 0
  constructor(readonly service: Service, readonly environment: Environment, readonly maxSeries = 512) {
    if (!services.includes(service) || !environments.includes(environment) || !Number.isSafeInteger(maxSeries) || maxSeries < 1 || maxSeries > 4096) throw new RangeError('INVALID_METRIC_CONTEXT')
    this.set('process_start_time_seconds', Date.now() / 1000)
  }
  get seriesCount() { return this.count }
  private sample(name: MetricName, labels: Record<string, string>) {
    const definition: Definition | undefined = Object.hasOwn(definitions, name) ? definitions[name] : undefined
    if (!definition) throw new RangeError('UNKNOWN_METRIC')
    const allowed = definition.labels ?? {}
    if (Object.keys(labels).length !== Object.keys(allowed).length || Object.entries(labels).some(([k, v]) => !Object.hasOwn(allowed, k) || !allowed[k]!.includes(v))) throw new RangeError('INVALID_METRIC_LABEL')
    const ordered = Object.fromEntries(Object.keys(allowed).sort().map(k => [k, labels[k]!]))
    const key = JSON.stringify(ordered)
    let group = this.series.get(name)
    let sample = group?.get(key)
    if (!sample) {
      const cost = definition.type === 'histogram' ? definition.buckets!.length + 3 : 1
      if (this.count + cost > this.maxSeries) throw new RangeError('METRIC_SERIES_BUDGET')
      sample = { labels: ordered, value: 0, count: 0, buckets: (definition.buckets ?? []).map(() => 0) }
      if (!group) { group = new Map(); this.series.set(name, group) }
      group.set(key, sample); this.count += cost
    }
    return sample
  }
  set(name: MetricName, value: number, labels: Record<string, string> = {}) {
    numeric(value)
    if (metricDefinitions[name]?.type === 'histogram') throw new RangeError('METRIC_TYPE_MISMATCH')
    this.sample(name, labels).value = value
  }
  increment(name: MetricName, labels: Record<string, string> = {}, value = 1) {
    numeric(value)
    if (metricDefinitions[name]?.type !== 'counter') throw new RangeError('METRIC_TYPE_MISMATCH')
    const sample = this.sample(name, labels)
    sample.value = numeric(sample.value + value)
  }
  observe(name: MetricName, value: number, labels: Record<string, string> = {}) {
    numeric(value)
    const definition = metricDefinitions[name]
    if (definition?.type !== 'histogram') throw new RangeError('METRIC_TYPE_MISMATCH')
    const sample = this.sample(name, labels)
    sample.value = numeric(sample.value + value); sample.count++
    definition.buckets!.forEach((bound, i) => { if (value <= bound) sample.buckets[i] = sample.buckets[i]! + 1 })
  }
  /** Replace a durable SQL histogram snapshot; retries cannot count an event twice. */
  snapshotHistogram(name: MetricName, count: number, sum: number, buckets: readonly number[]) {
    numeric(count); numeric(sum)
    const definition = metricDefinitions[name]
    if (definition?.type !== 'histogram' || !Number.isSafeInteger(count) || buckets.length !== definition.buckets!.length || buckets.some((value, index) => !Number.isSafeInteger(value) || value < 0 || value > count || (index > 0 && value < buckets[index - 1]!))) throw new RangeError('INVALID_HISTOGRAM_SNAPSHOT')
    const sample = this.sample(name, {})
    sample.count = count; sample.value = sum; sample.buckets = [...buckets]
  }
  render() {
    const lines: string[] = []
    for (const name of [...this.series.keys()].sort()) {
      const definition = metricDefinitions[name], metric = `blobbus_${name}`
      lines.push(`# HELP ${metric} ${definition.help}`, `# TYPE ${metric} ${definition.type}`)
      for (const sample of this.series.get(name)!.values()) {
        const labels = { service: this.service, environment: this.environment, ...sample.labels }
        const emit = (suffix: string, value: number, extra: Record<string, string> = {}) => lines.push(`${metric}${suffix}{${Object.entries({ ...labels, ...extra }).map(([k, v]) => `${k}="${escaped(v)}"`).join(',')}} ${value}`)
        if (definition.type === 'histogram') {
          definition.buckets!.forEach((bound, i) => emit('_bucket', sample.buckets[i]!, { le: String(bound) }))
          emit('_bucket', sample.count, { le: '+Inf' }); emit('_sum', sample.value); emit('_count', sample.count)
        } else emit('', sample.value)
      }
    }
    return lines.join('\n') + '\n'
  }
}
