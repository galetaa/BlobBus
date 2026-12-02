import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ApplicationManifest } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { study } from '../../benchmark-runner/dist/plan.js'
import { networkRuntimeFingerprint } from '../../benchmark-runner/dist/network-runtime.js'
import { ResearchNetworkComparisonWorker } from './benchmark-network-comparison-worker.js'
import type { NetworkInspection } from './benchmark-network-adapter.js'
import { IncrementalNetworkComparisonAdapter } from './benchmark-network-comparison-adapter.js'
import { networkEnvironment, networkStart, type NetworkActor, type NetworkEnvironment, type NetworkRunView, type NetworkSelection, type NetworkStart } from './benchmark-network-config.js'
import { prepareNetworkWorkload } from './benchmark-network-workload.js'
import { auditNetworkFaultEvidence, type NetworkFaultController, type NetworkFaultEvidence } from './benchmark-network-faults.js'

const presets = ['calldata_immediate_v1','calldata_batched_v1','blob_full_timeout_v1','bam_like_v1','auto_current_v1','edf_drr_auto_v1','amfs_adapt_v1','blobbus_v1'] as const
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const idHash = z.string().regex(/^0x[a-f0-9]{64}$/)
const unsignedDecimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const cellSchema = z.strictObject({
  scenario: z.string().regex(/^W[12467]-[A-Za-z0-9-]+$/), seed: z.number().int().positive(),
  fork: z.literal('electra'), workloadSha256: sha, resourcesSha256: sha, resetSnapshotSha256: sha,
})
export type NetworkComparisonCell = z.infer<typeof cellSchema>
export interface NetworkComparisonRow extends NetworkComparisonCell {
  id: string
  preset: typeof presets[number]
  series: 'CONTROLLED_COMPARISON' | 'FAULT_QUALIFICATION'
}
export interface NetworkComparisonPlan {
  version: 'bb1-network-comparison-v1'
  source: 'LOCAL_EL_CL'
  designSha256: string
  runtimeSha256: string
  scope: 'QUALIFICATION_MATRIX' | 'DECLARED_NETWORK_SLICE'
  timelineMs: { warmup: 120000; steady: 1800000; drain: 600000 }
  rows: NetworkComparisonRow[]
  claim: 'NOT_EXECUTED_BY_PLAN'
}
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]))
  return typeof value === 'bigint' ? String(value) : value
}
export const comparisonJson = (value: unknown) => JSON.stringify(sorted(value))
export const comparisonSha256 = (value: unknown) => createHash('sha256').update(comparisonJson(value)).digest('hex')
const same = (a: unknown, b: unknown) => comparisonJson(a) === comparisonJson(b)
function require(value: unknown, reason: string): asserts value { if (!value) throw Error(reason) }

export function networkQualificationCells() {
  return [
    ...['W1-1', 'W2-20-256', 'W4-20-1'].flatMap(scenario => [2001,2002,2003,2004,2005].map(seed => ({ scenario, seed, fork: 'electra' as const }))),
    ...['W6-duplicates-1','W6-duplicates-10','W7-outages'].map(scenario => ({ scenario, seed: 2001, fork: 'electra' as const })),
  ]
}
export function createNetworkComparisonPlan(cellsInput: unknown, runtimeSha256: string): NetworkComparisonPlan {
  const cells = z.array(cellSchema).min(1).max(100).parse(cellsInput)
  sha.parse(runtimeSha256)
  const core = study(), keys = cells.map(c => `${c.fork}/${c.scenario}/${c.seed}`)
  require(new Set(keys).size === keys.length, 'DUPLICATE_NETWORK_COMPARISON_CELL')
  for (const c of cells) require(core.offeredScenario(c.scenario) && core.seeds['held-out'].includes(c.seed), 'UNKNOWN_NETWORK_COMPARISON_CELL')
  const full = same([...keys].sort(), networkQualificationCells().map(c => `${c.fork}/${c.scenario}/${c.seed}`).sort())
  return { version: 'bb1-network-comparison-v1', source: 'LOCAL_EL_CL', designSha256: core.freezeSha256,
    runtimeSha256, scope: full ? 'QUALIFICATION_MATRIX' : 'DECLARED_NETWORK_SLICE',
    timelineMs: { warmup: 120000, steady: 1800000, drain: 600000 },
    rows: cells.flatMap(c => presets.map(preset => ({ ...c, preset, id: `${c.fork}/${c.scenario}/${c.seed}/${preset}`,
      series: /^W[67]-/.test(c.scenario) ? 'FAULT_QUALIFICATION' as const : 'CONTROLLED_COMPARISON' as const }))),
    claim: 'NOT_EXECUTED_BY_PLAN' }
}

export interface ObservedComparisonArm {
  version: 'bb1-observed-network-comparison-arm-v1'
  source: 'LOCAL_EL_CL'
  row: NetworkComparisonRow
  profileSha256: string
  runtimeSha256: string
  resetSnapshotSha256: string
  resourcesSha256: string
  initial: { genesisHash: string; headHash: string; headNumber: string; nonce: string }
  run: NetworkRunView
  resultEncoding: string
  membership: { transactionHash: string; eventIds: string[]; actualPreset: string; profileSha256: string }[]
  dispatch: { eventId: string; acceptedAt: string; deadlineAt: string; firstRpcAcceptedAt: string | null }[]
  faultEvidence: NetworkFaultEvidence
  senderObservations?: { transactionHash: string; startedAt: string; finishedAt: string | null; outcome: string | null }[]
  independentApplicationObservation: null
}
export interface NetworkComparisonDriver {
  capabilities(row: NetworkComparisonRow): Promise<{ available: boolean; reasons: string[] }>
  execute(row: NetworkComparisonRow, directory: string, signal: AbortSignal): Promise<ObservedComparisonArm>
}

// A prepared arm is a disposable application/DB/EL+CL snapshot. Its creation is
// deliberately typed and explicit; this runner never resets an arbitrary live
// deployment or authorizes spend based on a browser-supplied URL.
export interface PreparedComparisonArm {
  manifest: ApplicationManifest
  environment: NetworkEnvironment
  publisherDb: Pool
  contextId: string
  actor: NetworkActor
  workloadId: string
  profileSha256: string
  resetSnapshotSha256: string
  faultController?: NetworkFaultController
  close: () => Promise<void>
}
export interface PreparedComparisonFactory {
  inspect(row: NetworkComparisonRow): Promise<{ available: boolean; reasons: string[] }>
  // Connect to the already prepared stack. Must be idempotent for the row and
  // MUST NOT reset/restore a chain or database while reconnecting after a crash.
  open(row: NetworkComparisonRow, directory: string): Promise<PreparedComparisonArm>
}
export function observedResources(inspection: NetworkInspection) {
  return { admissionPolicy: inspection.policy.document, deploymentBudget: inspection.budget.deployment,
    enforcedBudget: inspection.budget.limits }
}

const comparisonStartSchema = z.strictObject({ version: z.literal('bb1-network-comparison-start-v1'),
  rowId: z.string().min(1).max(200), actorId: z.uuid(), idempotencyKey: z.uuid(), body: networkStart, sha256: sha })

// Save the exact command before starting the potentially long, resumable known-ID
// sweep. A crash before create(run) must reuse its review, body and key, not make
// a new review that discards the durable start cursor. An expired review whose
// start never began still fails STALE_DRY_RUN in the worker.
export async function comparisonStartCommand(directory: string, rowId: string, actorId: string, selection: NetworkSelection,
  prepare: () => Promise<NetworkStart>) {
  const path = resolve(directory, 'start-command.json')
  let command: z.infer<typeof comparisonStartSchema>
  try { command = comparisonStartSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) }
  catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
    const content = { version: 'bb1-network-comparison-start-v1' as const, rowId, actorId,
      idempotencyKey: randomUUID(), body: networkStart.parse(await prepare()) }
    command = comparisonStartSchema.parse({ ...content, sha256: comparisonSha256(content) })
    require(same(command.body.selection, selection), 'NETWORK_COMPARISON_START_CONTEXT_MISMATCH')
    immutable(path, command)
  }
  const { sha256, ...content } = command
  require(sha256 === comparisonSha256(content), 'NETWORK_COMPARISON_START_CHECKSUM_MISMATCH')
  require(command.rowId === rowId && command.actorId === actorId && same(command.body.selection, selection), 'NETWORK_COMPARISON_START_CONTEXT_MISMATCH')
  return { body: command.body, idempotencyKey: command.idempotencyKey }
}

const w6Input = z.strictObject({ version: z.literal('bb1-network-w6-observations-v1'), scenario: z.string(), seed: z.number().int(),
  designSha256: sha, sourceOfferedRowsSha256: sha,
  offers: z.array(z.strictObject({ eventId: z.string().regex(/^0x[a-f0-9]{64}$/), offerAtMs: z.number().int().nonnegative(),
    injection: z.enum(['INVALID_SIGNATURE','DUPLICATE','AUTHORIZED_CONFLICT','MAX_PAYLOAD','RELEASE_WITHHELD']).nullable() })).min(1).max(100000),
  conflicts: z.array(z.strictObject({ eventA: z.string(), eventB: z.string(), kind: z.literal('SAME_POSITION') })),
})
type W6Input = z.infer<typeof w6Input>
function w6Qualification(input: W6Input, run: NetworkRunView) {
  const outcomes = run.eventOutcomes ?? []
  require(outcomes.length === input.offers.length && outcomes.every((outcome, index) =>
    outcome.eventId === input.offers[index]!.eventId && outcome.plannedAtMs === input.offers[index]!.offerAtMs), 'NETWORK_FAULT_OFFER_COVERAGE_MISMATCH')
  const at = (kind: W6Input['offers'][number]['injection']) => input.offers.flatMap((offer, index) => offer.injection === kind ? [outcomes[index]!] : [])
  const invalid = at('INVALID_SIGNATURE'), duplicates = at('DUPLICATE'), conflicts = at('AUTHORIZED_CONFLICT'), maximum = at('MAX_PAYLOAD'), withheld = at('RELEASE_WITHHELD')
  return outcomes.every(v => v.offeredAt !== null && v.attempts > 0) && invalid.length > 0 &&
    invalid.every(v => v.admission === 'REJECTED' && v.errorCode === 'INVALID_SIGNATURE') &&
    duplicates.some(v => v.lastResult === 'DUPLICATE') && conflicts.length === 1 && conflicts.every(v => v.errorCode === 'SEQUENCE_CONFLICT' &&
      input.conflicts.some(c => c.eventA === v.eventId || c.eventB === v.eventId)) &&
    maximum.length === 1 && maximum.every(v => v.attempts > 0) && withheld.length === 1 && withheld.every(v => v.attempts > 0) &&
    outcomes.some(v => (v.failureCounts?.PREDECESSOR_UNKNOWN ?? 0) > 0)
}
export function observedW6FaultEvidence(generated: Awaited<ReturnType<typeof prepareNetworkWorkload>>, run: NetworkRunView,
  conflicts: W6Input['conflicts']): NetworkFaultEvidence {
  const input = w6Input.parse({ version: 'bb1-network-w6-observations-v1', scenario: generated.provenance.scenario,
    seed: generated.provenance.seed, designSha256: generated.provenance.designSha256, sourceOfferedRowsSha256: generated.provenance.sourceOfferedRowsSha256,
    offers: generated.workload.events.map(e => ({ eventId: e.envelope.expectedEventId, offerAtMs: e.offerAtMs, injection: e.injection ?? null })), conflicts })
  return { required: true, verified: w6Qualification(input, run), observations: [input] }
}
function faultQualification(arm: ObservedComparisonArm) {
  if (arm.row.series !== 'FAULT_QUALIFICATION') return null
  if (!arm.faultEvidence.required) return false
  if (/^W6-/.test(arm.row.scenario)) {
    const input = w6Input.parse(arm.faultEvidence.observations[0])
    require(input.scenario === arm.row.scenario && input.seed === arm.row.seed && input.designSha256 === study().freezeSha256,
      'NETWORK_FAULT_INPUT_MISMATCH')
    const verified = w6Qualification(input, arm.run)
    require(verified === arm.faultEvidence.verified, 'NETWORK_FAULT_QUALIFICATION_MISMATCH')
    return verified
  }
  const verified = auditNetworkFaultEvidence(arm.faultEvidence, arm.run)
  require(verified === arm.faultEvidence.verified, 'NETWORK_FAULT_QUALIFICATION_MISMATCH')
  const dropped = new Set(arm.faultEvidence.observations.slice(1).flatMap(o => {
    const value = (o as { evidence: Record<string, unknown> }).evidence
    return value.kind === 'SEND_RESPONSE_DROPPED' && value.upstreamAccepted === true ? [String(value.transactionHash)] : []
  }))
  const start = Date.parse(arm.run.createdAt)
  // A controller's own RPC probe cannot prove that the sender experienced an
  // unknown outcome. Correlate the actually forwarded signed tx with its
  // durable publisher observation before qualifying the lost-response fault.
  const senderUnknown = (arm.senderObservations ?? []).some(o => dropped.has(o.transactionHash) && o.outcome === 'UNKNOWN' &&
    Date.parse(o.startedAt) >= start + 480000 && Date.parse(o.startedAt) < start + 510000)
  return verified && senderUnknown
}

// Concrete production adapter: real SDK admission, real publisher sender and
// independent reader observations. The factory supplies a fresh operator-owned
// stack; the DB connection is used read-only for profile and membership audit.
export class PublisherNetworkComparisonDriver implements NetworkComparisonDriver {
  constructor(private readonly factory: PreparedComparisonFactory, private readonly runtimeSha256: string) {
    sha.parse(runtimeSha256)
    require(networkRuntimeFingerprint().runtimeSha256 === runtimeSha256, 'NETWORK_COMPARISON_RUNTIME_MISMATCH')
  }
  async capabilities(row: NetworkComparisonRow) {
    return this.factory.inspect(row)
  }
  async execute(row: NetworkComparisonRow, directory: string, signal: AbortSignal): Promise<ObservedComparisonArm> {
    const capability = await this.capabilities(row)
    require(capability.available, capability.reasons.join(','))
    const prepared = await this.factory.open(row, directory)
    let runner: ResearchNetworkComparisonWorker | undefined
    try {
      const env = networkEnvironment.parse(prepared.environment)
      const runtime = networkRuntimeFingerprint()
      require(runtime.runtimeSha256 === this.runtimeSha256, 'NETWORK_COMPARISON_RUNTIME_MISMATCH')
      immutable(resolve(directory, 'runtime-index.json'), runtime)
      require(env.source === 'LOCAL_EL_CL' && env.allowSpend && env.dedicatedPayer && env.drainTimeoutMs === 600000,
        'NETWORK_COMPARISON_REQUIRES_DECLARED_LOCAL_RESOURCES')
      require(prepared.manifest.domain.chainId !== 1n && prepared.resetSnapshotSha256 === row.resetSnapshotSha256, 'NETWORK_COMPARISON_SNAPSHOT_MISMATCH')
      for (const origin of [env.publisherOrigin, env.readerOrigin]) require(['localhost','127.0.0.1','[::1]'].includes(new URL(origin).hostname), 'NETWORK_COMPARISON_REQUIRES_LOOPBACK_SERVICES')
      const workload = env.workloads.find(w => w.id === prepared.workloadId)
      require(workload?.sha256 === row.workloadSha256, 'NETWORK_COMPARISON_WORKLOAD_MISMATCH')
      const generated = await prepareNetworkWorkload(row.scenario, row.seed, String(prepared.manifest.domain.chainId), prepared.manifest.domain.verifyingContract)
      require(generated.applicationSha256 === prepared.manifest.digest &&
        createHash('sha256').update(generated.workloadBytes).digest('hex') === row.workloadSha256 &&
        readBounded(workload.file, 128 * 1024 * 1024).equals(generated.workloadBytes), 'NETWORK_COMPARISON_FROZEN_WORKLOAD_MISMATCH')
      if (row.scenario === 'W7-outages') {
        require(prepared.faultController, 'NETWORK_FAULT_CONTROLLER_NOT_CONFIGURED')
        require(new URL(readBounded(env.elUrlFile, 8192).toString('utf8').trim()).origin === prepared.faultController.elProxyOrigin,
          'NETWORK_FAULT_EL_ROUTE_MISMATCH')
      }
      immutable(resolve(directory, 'prepared-context.json'), { contextId: prepared.contextId,
        profileSha256: prepared.profileSha256, manifestDigest: prepared.manifest.digest,
        environmentSha256: comparisonSha256(env), resetSnapshotSha256: prepared.resetSnapshotSha256,
        faultControllerSha256: prepared.faultController?.configSha256 ?? null })
      const validate = async () => {
        const binding = (await prepared.publisherDb.query(`SELECT decision->'researchComparison' AS binding,decision->'profile' AS profile
          FROM publisher.scheduler_waits WHERE context_id=$1 AND decision ? 'researchComparison' ORDER BY id LIMIT 1`, [prepared.contextId])).rows[0]
        require(binding && binding.binding.profileSha256 === prepared.profileSha256 && binding.binding.preset === row.preset &&
          binding.profile.runtimeSha256 === this.runtimeSha256 && binding.profile.manifestDigest === prepared.manifest.digest &&
          binding.profile.policyDigest === env.policyDigest && binding.profile.scope === 'LOCAL_DISPOSABLE_RESEARCH' &&
          binding.profile.source === 'LOCAL_EL_CL' && binding.profile.isolated === true && binding.profile.disposable === true &&
          binding.profile.payer === env.payer && binding.profile.chainId === String(prepared.manifest.domain.chainId),
        'NETWORK_COMPARISON_WORKER_PROFILE_MISMATCH')
        const mismatch = await prepared.publisherDb.query(`SELECT 1 FROM publisher.batches WHERE context_id=$1 AND
          (decision->'researchComparison'->>'profileSha256' IS DISTINCT FROM $2 OR decision->>'algorithm' IS DISTINCT FROM $3) LIMIT 1`,
        [prepared.contextId, prepared.profileSha256, row.preset])
        require(!mismatch.rowCount, 'NETWORK_COMPARISON_MIXED_DISPATCH_POLICIES')
      }
      await validate()
      const adapter = new IncrementalNetworkComparisonAdapter(env, prepared.manifest, { scenario: row.scenario, preset: row.preset })
      const journal = resolve(directory, 'network-journal')
      const configPath = resolve(directory, 'network-environment.json')
      const configuration = JSON.stringify({ version: 1, environments: [env] }) + '\n'
      try { writeFileSync(configPath, configuration, { flag: 'wx', mode: 0o600, flush: true }) }
      catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST' && readFileSync(configPath, 'utf8') === configuration)) throw e }
      runner = new ResearchNetworkComparisonWorker({ manifest: prepared.manifest, directory: journal, configPath,
        adapterFactory: () => adapter, researchComparison: { preset: row.preset, profileSha256: prepared.profileSha256, scenario: row.scenario, validate } })
      const existing = runner.list(prepared.actor)
      require(existing.length <= 1, 'NETWORK_COMPARISON_MULTIPLE_RUNS')
      const initialPath = resolve(directory, 'initial-inspection.json')
      let initial: NetworkInspection
      try {
        const saved = JSON.parse(readFileSync(initialPath, 'utf8')) as { inspection: NetworkInspection; sha256: string }
        require(saved.sha256 === comparisonSha256(saved.inspection), 'NETWORK_INITIAL_INSPECTION_CHECKSUM_MISMATCH')
        initial = saved.inspection
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') || existing.length) throw error
        initial = await adapter.inspect(prepared.actor.session, signal)
        immutable(initialPath, { inspection: initial, sha256: comparisonSha256(initial) })
      }
      require(comparisonSha256(observedResources(initial)) === row.resourcesSha256, 'NETWORK_COMPARISON_RESOURCE_MISMATCH')
      let run = existing[0]
      if (!run) {
        const selection = { configId: env.id, workloadId: prepared.workloadId, source: 'LOCAL_EL_CL' as const,
          preset: 'blobbus_v1' as const, budgetLimitWei: env.maxBudgetWei, allowSpend: true }
        const command = await comparisonStartCommand(directory, row.id, prepared.actor.userId, selection, async () => {
          const preflight = await runner!.preflight(selection, prepared.actor)
          require(preflight.startAllowed && preflight.durationMs === 1920000 && preflight.warmupMs === 120000 && preflight.seed === String(row.seed),
            `NETWORK_COMPARISON_PREFLIGHT:${preflight.reasonCodes.join(',')}`)
          return { selection, reviewId: preflight.reviewId, reviewSha256: preflight.reviewSha256,
            reason: 'Pinned isolated network comparison ' + row.id }
        })
        run = await runner.start(command.body, command.idempotencyKey, prepared.actor)
      } else if (!['COMPLETED','STOPPED','FAILED'].includes(run.lifecycle)) {
        // Resuming a non-terminal run preserves its original durable deadlines.
        // Never extend a terminal UNRESOLVED arm's preregistered drain window.
        run = await runner.resume(run.runId, randomUUID(), prepared.actor)
      }
      await prepared.faultController?.activate(run.runId, run.createdAt)
      const runInitial = runner.initial(run.runId, prepared.actor)
      while (!['COMPLETED','STOPPED','FAILED'].includes(run.lifecycle)) {
        signal.throwIfAborted()
        await sleep(250, undefined, { signal })
        run = runner.get(run.runId, prepared.actor)
      }
      await validate()
      require(networkRuntimeFingerprint().runtimeSha256 === this.runtimeSha256, 'NETWORK_COMPARISON_RUNTIME_MISMATCH')
      require(run.researchComparison?.profileSha256 === prepared.profileSha256 && run.researchComparison.preset === row.preset, 'NETWORK_COMPARISON_RESULT_PROFILE_MISMATCH')
      const members = await prepared.publisherDb.query(`SELECT encode(t.tx_hash,'hex') AS tx_hash,
        b.decision->>'algorithm' AS algorithm,b.decision->'researchComparison'->>'profileSha256' AS profile,
        array_agg(encode(m.event_id,'hex') ORDER BY m.record_index) AS event_ids
        FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id JOIN publisher.batches b ON b.id=f.batch_id
        JOIN publisher.batch_members m ON m.batch_id=b.id WHERE f.context_id=$1 AND t.tx_hash IS NOT NULL
        GROUP BY t.tx_hash,b.decision ORDER BY t.tx_hash`, [prepared.contextId])
      const dispatch = await prepared.publisherDb.query(`SELECT encode(q.event_id,'hex') AS event_id,q.accepted_at,q.deadline_at,
        min(s.finished_at) FILTER(WHERE s.outcome='ACCEPTED') AS rpc_accepted_at
        FROM publisher.queue_items q LEFT JOIN publisher.batch_members m ON m.context_id=q.context_id AND m.event_id=q.event_id
        LEFT JOIN publisher.nonce_families f ON f.batch_id=m.batch_id LEFT JOIN publisher.tx_attempts t ON t.family_id=f.id
        LEFT JOIN publisher.tx_send_observations s ON s.attempt_id=t.id WHERE q.context_id=$1
        GROUP BY q.event_id,q.accepted_at,q.deadline_at ORDER BY q.event_id`, [prepared.contextId])
      const sender = await prepared.publisherDb.query(`SELECT encode(t.tx_hash,'hex') AS tx_hash,s.started_at,s.finished_at,s.outcome
        FROM publisher.tx_send_observations s JOIN publisher.tx_attempts t ON t.id=s.attempt_id
        JOIN publisher.nonce_families f ON f.id=t.family_id WHERE f.context_id=$1 ORDER BY s.started_at,s.id`, [prepared.contextId])
      const conflicts = /^W6-/.test(row.scenario) ? await prepared.publisherDb.query(`SELECT encode(event_a,'hex') AS event_a,
        encode(event_b,'hex') AS event_b FROM publisher.conflict_evidence WHERE context_id=$1 AND kind='SAME_POSITION' ORDER BY id`, [prepared.contextId]) : { rows: [] }
      const faultEvidence = prepared.faultController ? await prepared.faultController.evidence() : /^W6-/.test(row.scenario)
        ? observedW6FaultEvidence(generated, run, conflicts.rows.map(v => ({ eventA: '0x' + v.event_a, eventB: '0x' + v.event_b, kind: 'SAME_POSITION' as const })))
        : { required: false, verified: false, observations: [] }
      return { version: 'bb1-observed-network-comparison-arm-v1', source: 'LOCAL_EL_CL', row,
        profileSha256: prepared.profileSha256, runtimeSha256: this.runtimeSha256,
        resetSnapshotSha256: prepared.resetSnapshotSha256, resourcesSha256: row.resourcesSha256,
        initial: runInitial,
        run, resultEncoding: JSON.stringify({ ...run, resultSha256: null, needsResume: false }),
        membership: members.rows.map(v => ({ transactionHash: '0x' + v.tx_hash, eventIds: v.event_ids.map((id: string) => '0x' + id), actualPreset: v.algorithm, profileSha256: v.profile })),
        dispatch: dispatch.rows.map(v => ({ eventId: '0x' + v.event_id, acceptedAt: v.accepted_at.toISOString(), deadlineAt: v.deadline_at.toISOString(), firstRpcAcceptedAt: v.rpc_accepted_at?.toISOString() ?? null })),
        senderObservations: sender.rows.map(v => ({ transactionHash: '0x' + v.tx_hash, startedAt: v.started_at.toISOString(), finishedAt: v.finished_at?.toISOString() ?? null, outcome: v.outcome })),
        faultEvidence, independentApplicationObservation: null }
    } finally { await runner?.close(); await prepared.close() }
  }
}

export function auditObservedArm(arm: ObservedComparisonArm, row: NetworkComparisonRow, runtime: string) {
  require(arm.version === 'bb1-observed-network-comparison-arm-v1' && arm.source === 'LOCAL_EL_CL' && same(arm.row, row) && arm.runtimeSha256 === runtime, 'NETWORK_ARM_IDENTITY_MISMATCH')
  require(arm.run.source === 'LOCAL_EL_CL' && arm.run.provenance === 'OBSERVED_NETWORK' && arm.run.activeFork === row.fork &&
    arm.run.seed === String(row.seed) && arm.run.workloadSha256 === row.workloadSha256 &&
    arm.resourcesSha256 === row.resourcesSha256 && arm.resetSnapshotSha256 === row.resetSnapshotSha256, 'NETWORK_ARM_PROVENANCE_MISMATCH')
  require(arm.run.researchComparison?.preset === row.preset && arm.run.researchComparison.profileSha256 === arm.profileSha256, 'NETWORK_ARM_POLICY_MISMATCH')
  require(arm.independentApplicationObservation === null && arm.run.progress.applied === null, 'NETWORK_APPLICATION_NOT_OBSERVED')
  require(same(JSON.parse(arm.resultEncoding), { ...arm.run, resultSha256: null, needsResume: false }) &&
    arm.run.resultSha256 === createHash('sha256').update(arm.resultEncoding).digest('hex'), 'NETWORK_RESULT_CHECKSUM_MISMATCH')
  const outcomes = z.array(z.object({ eventId: idHash, plannedAtMs: z.number().int().min(0).max(1919999),
    admission: z.enum(['PENDING','UNKNOWN','ACCEPTED','REJECTED']), attempts: z.number().int().nonnegative(),
    offeredAt: z.iso.datetime().nullable() })).min(1).max(100000).parse(arm.run.eventOutcomes)
  const offered = new Set(outcomes.map(e => e.eventId))
  const actualOffered = outcomes.filter(e => e.offeredAt !== null), accepted = outcomes.filter(e => e.admission === 'ACCEPTED')
  const progress = arm.run.progress
  for (const key of ['planned','offered','accepted','rejected','unknownAdmissions','included','finalized','verifiedAvailable','censored','paidTransactions','paidRevertedTransactions'] as const)
    require(Number.isSafeInteger(progress[key]) && progress[key] >= 0, 'NETWORK_COUNT_CONSERVATION_MISMATCH')
  require(progress.planned === outcomes.length && progress.offered === actualOffered.length && progress.accepted === accepted.length &&
    progress.rejected === outcomes.filter(e => e.admission === 'REJECTED').length && progress.unknownAdmissions === outcomes.filter(e => e.admission === 'UNKNOWN').length &&
    outcomes.every(e => (e.offeredAt === null) === (e.attempts === 0) && (e.admission === 'PENDING' || e.offeredAt !== null)), 'NETWORK_COUNT_CONSERVATION_MISMATCH')
  require(progress.uniquePlanned === offered.size && progress.uniqueOffered === new Set(actualOffered.map(e => e.eventId)).size &&
    progress.uniqueAccepted === new Set(accepted.map(e => e.eventId)).size, 'NETWORK_COUNT_CONSERVATION_MISMATCH')
  for (const key of ['finalizedWei','provisionalWei','upperReservedWei'] as const) unsignedDecimal.parse(progress[key])
  const memberships = new Map(arm.membership.map(m => [m.transactionHash, m]))
  require(memberships.size === arm.membership.length, 'NETWORK_DUPLICATE_MEMBERSHIP')
  let finalized = 0n, provisional = 0n, reverted = 0n, paidTransactions = 0, paidReverts = 0
  const receipts = new Set<string>(), canonicalTransactions = new Set<string>(), completedProofs = new Map<string, Set<string>>()
  for (const receipt of arm.run.receipts) {
    z.object({ transactionHash: idHash, blockHash: idHash, blockNumber: unsignedDecimal, gasUsed: unsignedDecimal,
      effectiveGasPrice: unsignedDecimal, blobGasUsed: unsignedDecimal, blobGasPrice: unsignedDecimal, actualWei: unsignedDecimal,
      success: z.boolean(), transport: z.enum(['BLOB','CALLDATA']), state: z.enum(['PROVISIONAL','FINALIZED','ORPHANED']) }).parse(receipt)
    const key = receipt.transactionHash + '/' + receipt.blockHash
    require(!receipts.has(key), 'NETWORK_DUPLICATE_RECEIPT'); receipts.add(key)
    const actual = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) + BigInt(receipt.blobGasUsed) * BigInt(receipt.blobGasPrice)
    require(actual === BigInt(receipt.actualWei), 'NETWORK_RECEIPT_ARITHMETIC_MISMATCH')
    require(receipt.transport === 'BLOB' ? receipt.blobGasUsed === '131072' : receipt.blobGasUsed === '0' && receipt.blobGasPrice === '0', 'NETWORK_RECEIPT_TRANSPORT_MISMATCH')
    if (receipt.state === 'ORPHANED') continue
    require(!canonicalTransactions.has(receipt.transactionHash), 'NETWORK_DUPLICATE_CANONICAL_TRANSACTION')
    canonicalTransactions.add(receipt.transactionHash)
    const member = memberships.get(receipt.transactionHash)
    require(member && member.actualPreset === row.preset && member.profileSha256 === arm.profileSha256 &&
      member.eventIds.length > 0 && member.eventIds.every(id => offered.has(id)), 'NETWORK_PAYER_COST_NOT_ATTRIBUTABLE')
    paidTransactions++; if (!receipt.success) paidReverts++
    if (receipt.state === 'FINALIZED') {
      finalized += actual
      if (!receipt.success) reverted += actual
      else for (const id of member.eventIds) {
        const proofs = completedProofs.get(id) ?? new Set<string>()
        proofs.add(receipt.transactionHash); completedProofs.set(id, proofs)
      }
    }
    else provisional += actual
  }
  require(String(finalized) === arm.run.progress.finalizedWei && String(provisional) === arm.run.progress.provisionalWei, 'NETWORK_LEDGER_TOTAL_MISMATCH')
  require(paidTransactions === progress.paidTransactions && paidReverts === progress.paidRevertedTransactions, 'NETWORK_PAID_COUNT_MISMATCH')
  const observations = z.array(z.object({ eventId: idHash, found: z.boolean(), verified: z.boolean(), available: z.boolean(), finalized: z.boolean(),
    included: z.boolean(), transactionHashes: z.array(idHash) })).max(100000).parse(arm.run.eventObservations)
  require(new Set(observations.map(o => o.eventId)).size === observations.length && observations.every(o => offered.has(o.eventId)), 'NETWORK_COMPLETED_COHORT_MISMATCH')
  const complete = observations.filter(o => o.verified && o.available && o.finalized)
  require(complete.every(o => o.found && o.included && o.transactionHashes.some(tx => completedProofs.get(o.eventId)?.has(tx))), 'NETWORK_COMPLETED_RECEIPT_PROOF_MISSING')
  const completed = complete.map(o => o.eventId).sort()
  require(new Set(completed).size === completed.length && completed.every(id => offered.has(id)), 'NETWORK_COMPLETED_COHORT_MISMATCH')
  require(completed.length === progress.finalized && observations.filter(o => o.included).length === progress.included &&
    observations.filter(o => o.verified && o.available).length === progress.verifiedAvailable && offered.size - completed.length === progress.censored, 'NETWORK_READER_COUNT_MISMATCH')
  const settled = arm.run.lifecycle === 'COMPLETED' && arm.run.completeness !== 'UNRESOLVED' && provisional === 0n && arm.run.progress.upperReservedWei === '0' && arm.run.progress.unknownAdmissions === 0
  const faultQualified = faultQualification(arm)
  require(!settled || progress.uniqueAccepted! <= completed.length, 'NETWORK_COUNT_CONSERVATION_MISMATCH')
  return { settled, completedIds: completed, completedIdsSha256: comparisonSha256(completed), offeredIdsSha256: comparisonSha256([...offered].sort()),
    requestScheduleSha256: comparisonSha256(outcomes.map(e => ({ eventId: e.eventId, plannedAtMs: e.plannedAtMs }))),
    finalizedWei: String(finalized), provisionalWei: String(provisional), paidRevertedWei: String(reverted),
    upperReservedWei: arm.run.progress.upperReservedWei, faultQualified, applied: null }
}

function rational(numerator: bigint, denominator: bigint) {
  if (!denominator) return null
  const gcd = (a: bigint, b: bigint): bigint => b ? gcd(b, a % b) : a < 0n ? -a : a
  const divisor = gcd(numerator, denominator)
  return { numerator: String(numerator / divisor), denominator: String(denominator / divisor) }
}
export function pairedObservedArms(variant: ObservedComparisonArm, baseline: ObservedComparisonArm, runtime: string) {
  const left = auditObservedArm(variant, variant.row, runtime), right = auditObservedArm(baseline, baseline.row, runtime)
  for (const key of ['source','runtimeSha256','resetSnapshotSha256','resourcesSha256'] as const)
    require(variant[key] === baseline[key], 'UNMATCHED_NETWORK_PAIR_' + key)
  for (const key of ['scenario','seed','fork','workloadSha256'] as const)
    require(variant.row[key] === baseline.row[key], 'UNMATCHED_NETWORK_PAIR_' + key)
  require(variant.initial.genesisHash === baseline.initial.genesisHash && variant.run.manifestDigest === baseline.run.manifestDigest &&
    left.offeredIdsSha256 === right.offeredIdsSha256 && left.requestScheduleSha256 === right.requestScheduleSha256, 'UNMATCHED_NETWORK_PAIR_COHORT')
  const comparable = left.settled && right.settled && left.completedIdsSha256 === right.completedIdsSha256 && left.completedIds.length > 0 &&
    left.faultQualified !== false && right.faultQualified !== false
  const latency = (arm: ObservedComparisonArm) => {
    const horizon = Date.parse(arm.run.createdAt) + 2520000, steady = Date.parse(arm.run.createdAt) + 120000
    const times = new Map<string, number>()
    for (const event of arm.run.eventOutcomes ?? []) times.set(event.eventId, Math.min(times.get(event.eventId) ?? Infinity, event.plannedAtMs))
    require(new Set(arm.dispatch.map(d => d.eventId)).size === arm.dispatch.length && arm.dispatch.every(d => times.has(d.eventId) &&
      Number.isFinite(Date.parse(d.acceptedAt)) && Number.isFinite(Date.parse(d.deadlineAt)) && Date.parse(d.deadlineAt) >= Date.parse(d.acceptedAt) &&
      (d.firstRpcAcceptedAt === null || Number.isFinite(Date.parse(d.firstRpcAcceptedAt)) && Date.parse(d.firstRpcAcceptedAt) >= Date.parse(d.acceptedAt))), 'INVALID_OBSERVED_NETWORK_CLOCK')
    const records = arm.dispatch.filter(d => (times.get(d.eventId) ?? -1) >= 120000)
    const waits = records.filter(d => d.firstRpcAcceptedAt && Date.parse(d.firstRpcAcceptedAt) <= horizon)
      .map(d => Date.parse(d.firstRpcAcceptedAt!) - Date.parse(d.acceptedAt)).sort((a, b) => a - b)
    require(waits.every(v => Number.isSafeInteger(v) && v >= 0) && Number.isFinite(steady), 'INVALID_OBSERVED_NETWORK_CLOCK')
    const due = records.filter(d => Date.parse(d.deadlineAt) <= horizon)
    return { accepted: records.length, dispatched: waits.length, dispatchCensored: records.length - waits.length,
      due: due.length, missesUpperBound: due.filter(d => !d.firstRpcAcceptedAt || Date.parse(d.firstRpcAcceptedAt) > Date.parse(d.deadlineAt)).length,
      conditionalAcceptedToRpcP95Ms: waits[Math.ceil(waits.length * 0.95) - 1] ?? null }
  }
  const lv = latency(variant), rv = latency(baseline), delta = BigInt(left.finalizedWei) - BigInt(right.finalizedWei)
  return { seed: variant.row.seed, scenario: variant.row.scenario, fork: variant.row.fork, source: 'LOCAL_EL_CL',
    variant: variant.row.preset, baseline: baseline.row.preset, settled: left.settled && right.settled,
    identicalCompletedIds: left.completedIdsSha256 === right.completedIdsSha256,
    initialHeadMatched: variant.initial.headHash === baseline.initial.headHash,
    completedCount: { variant: left.completedIds.length, baseline: right.completedIds.length },
    costDifferenceWeiAtEqualCoverage: comparable ? String(delta) : null,
    descriptiveSavingFraction: comparable ? rational(-delta, BigInt(right.finalizedWei)) : null,
    conditionalP95DifferenceMs: lv.conditionalAcceptedToRpcP95Ms !== null && rv.conditionalAcceptedToRpcP95Ms !== null ? lv.conditionalAcceptedToRpcP95Ms - rv.conditionalAcceptedToRpcP95Ms : null,
    missFractionDifference: lv.due && rv.due ? rational(BigInt(lv.missesUpperBound * rv.due - rv.missesUpperBound * lv.due), BigInt(lv.due * rv.due)) : null,
    latency: { variant: lv, baseline: rv },
    causalFeeEffectClaim: false,
    limitation: 'Sequential fee observations and unknown RPC acceptance times remain explicit. Cost differences require settled equal completed cohorts; consumer application is unobserved.' }
}

function immutable(path: string, value: unknown) {
  const bytes = comparisonJson(value) + '\n'
  try { writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true }) }
  catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST' && readFileSync(path, 'utf8') === bytes)) throw e }
}
function runtimeInventoryFile(directory: string, expected: string) {
  let bytes: Buffer
  try { bytes = readBounded(join(directory, 'runtime-index.json'), 4 * 1024 * 1024) }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
  const index = z.strictObject({ version: z.literal('bb1-network-runtime-v1'), node: z.string(), lockfileSha256: sha,
    files: z.record(z.string().regex(/^(apps|packages)\/[A-Za-z0-9_./-]+$/).refine(p => !p.split('/').includes('..')), sha), runtimeSha256: sha,
  }).parse(JSON.parse(bytes.toString('utf8')))
  const identity = { version: index.version, node: index.node, lockfileSha256: index.lockfileSha256,
    files: Object.fromEntries(Object.entries(index.files).sort(([a], [b]) => a.localeCompare(b))) }
  require(index.runtimeSha256 === expected && createHash('sha256').update(JSON.stringify(identity)).digest('hex') === expected,
    'NETWORK_RUNTIME_INVENTORY_MISMATCH')
  return createHash('sha256').update(bytes).digest('hex')
}
export async function runNetworkComparison(plan: NetworkComparisonPlan, pin: string, root: string, driver: NetworkComparisonDriver, signal: AbortSignal) {
  require(comparisonSha256(plan) === pin, 'NETWORK_COMPARISON_PLAN_PIN_MISMATCH')
  const cells = [...new Map(plan.rows.map(r => [`${r.fork}/${r.scenario}/${r.seed}`, { scenario: r.scenario, seed: r.seed, fork: r.fork, workloadSha256: r.workloadSha256, resourcesSha256: r.resourcesSha256, resetSnapshotSha256: r.resetSnapshotSha256 }])).values()]
  require(same(plan, createNetworkComparisonPlan(cells, plan.runtimeSha256)), 'NETWORK_COMPARISON_MATRIX_COVERAGE_MISMATCH')
  const directory = resolve(root)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const lockFile = join(directory, 'comparison-lock.sqlite')
  try { writeFileSync(lockFile, '', { flag: 'wx', mode: 0o600 }) }
  catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST')) throw e }
  const lock = new DatabaseSync(lockFile)
  try {
  // OS-backed SQLite ownership survives worker errors and releases on crash.
  // A second campaign process cannot create a new publication concurrently.
  try { lock.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS writer(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE;') }
  catch { throw Error('NETWORK_COMPARISON_WRITER_BUSY') }
  immutable(join(directory, 'plan.json'), plan)
  const statuses = [], observed = new Map<string, ObservedComparisonArm>()
  for (const row of plan.rows) {
    signal.throwIfAborted()
    const target = join(directory, ...row.id.split('/'))
    mkdirSync(target, { recursive: true, mode: 0o700 })
    let arm: ObservedComparisonArm | undefined
    try { arm = JSON.parse(readFileSync(join(target, 'arm.json'), 'utf8')) as ObservedComparisonArm }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')) throw e }
    if (!arm) {
      const capability = await driver.capabilities(row)
      if (!capability.available) { statuses.push({ id: row.id, status: 'BLOCKED', reasons: capability.reasons }); continue }
      arm = await driver.execute(row, target, signal)
      auditObservedArm(arm, row, plan.runtimeSha256)
      immutable(join(target, 'arm.json'), arm)
      immutable(join(target, 'receipt.json'), { planSha256: pin, armSha256: comparisonSha256(arm),
        runtimeIndexSha256: runtimeInventoryFile(target, plan.runtimeSha256), row })
    } else {
      const receipt = JSON.parse(readFileSync(join(target, 'receipt.json'), 'utf8')) as { planSha256: string; armSha256: string; runtimeIndexSha256: string | null; row: NetworkComparisonRow }
      require(receipt.planSha256 === pin && receipt.armSha256 === comparisonSha256(arm) && same(receipt.row, row) &&
        receipt.runtimeIndexSha256 === runtimeInventoryFile(target, plan.runtimeSha256), 'NETWORK_COMPARISON_ARM_CHECKSUM_MISMATCH')
    }
    const audit = auditObservedArm(arm, row, plan.runtimeSha256)
    observed.set(row.id, arm)
    statuses.push({ id: row.id, status: 'OBSERVED', armSha256: comparisonSha256(arm), audit })
  }
  const pairs = cells.flatMap(c => {
    const prefix = `${c.fork}/${c.scenario}/${c.seed}/`, variant = observed.get(prefix + 'blobbus_v1')
    return variant ? presets.slice(0, -1).flatMap(preset => {
      const baseline = observed.get(prefix + preset)
      return baseline ? [pairedObservedArms(variant, baseline, plan.runtimeSha256)] : []
    }) : []
  })
  const report = { version: 'bb1-network-comparison-report-v1', planSha256: pin, source: 'LOCAL_EL_CL', scope: plan.scope,
    expected: plan.rows.length, observed: statuses.filter(s => s.status === 'OBSERVED').length, statuses, pairs,
    unqualifiedFaults: statuses.filter(s => 'audit' in s && s.audit?.faultQualified === false).length,
    status: !statuses.every(s => s.status === 'OBSERVED') ? 'BLOCKED' : statuses.some(s => 'audit' in s && s.audit?.faultQualified === false)
      ? 'OBSERVED_WITH_UNQUALIFIED_FAULTS' : 'OBSERVED_MATRIX',
    g7: 'REQUIRES_SEPARATE_STATISTICAL_AND_NETWORK_REVIEW',
    limitation: 'Sequential network policies do not share future fees. Preserve each real fee observation and reset provenance; missing consumer effects stay unknown. Terminal UNRESOLVED arms are never extended automatically.' }
  immutable(join(directory, 'report-' + comparisonSha256(report) + '.json'), report)
  return report
  } finally { lock.close() }
}
