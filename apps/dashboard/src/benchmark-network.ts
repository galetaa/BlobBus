import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { readBounded } from '@blobbus/config/files'
import { parseExactJson, type ApplicationManifest } from '@blobbus/config'
import { SubmissionFailure } from '@blobbus/sdk'
import {
  networkConfiguration, networkSelection, networkStart, networkWorkload, researchNetworkWorkload,
  NetworkBenchmarkError,
  type NetworkActor, type NetworkCapability, type NetworkEnvironment,
  type NetworkPreflight, type NetworkRunView, type NetworkSelection,
} from './benchmark-network-config.js'
import { HttpNetworkAdapter, networkWait, safeNetworkCode, type NetworkAdapter, type NetworkInspection, type NetworkSample } from './benchmark-network-adapter.js'
import { NetworkJournal, type StoredRun } from './benchmark-network-store.js'

export * from './benchmark-network-config.js'
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const fileSha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const iso = () => new Date().toISOString()
function fail(status: number, code: string): never { throw new NetworkBenchmarkError(status, code) }
const terminal = (v: NetworkRunView) => ['COMPLETED', 'STOPPED', 'FAILED'].includes(v.lifecycle)
export interface NetworkBenchmarkOptions {
  manifest: ApplicationManifest
  directory: string
  configPath?: string
  // Dependency injection is a code-level test seam, never a config/HTTP field.
  adapterFactory?: (e: NetworkEnvironment, m: ApplicationManifest) => NetworkAdapter
  preflightTimeoutMs?: number
  startTimeoutMs?: number
  // Code-level capability: never accepted from the browser or public policy.
  researchComparison?: { preset: string; profileSha256: string; scenario?: string; validate: () => Promise<void> }
}

export function enforceNetworkBudget(inspection: NetworkInspection, selection: NetworkSelection, environment: NetworkEnvironment, idle: boolean) {
  const b = inspection.budget
  const finalized = BigInt(b.finalizedWei), reserved = BigInt(b.reservedWei)
  const ceiling = BigInt(b.deployment.totalBudgetWei) - finalized
  if (selection.budgetLimitWei === '0' || BigInt(selection.budgetLimitWei) > BigInt(environment.maxBudgetWei)) fail(422, 'NETWORK_BUDGET_LIMIT')
  // The deployment ceiling is enforced by the production sender even if an
  // active policy is changed later. Reservations are NOT subtracted here: they
  // are still potentially payable and must fit inside the user's hard cap.
  if (ceiling < 0n || ceiling > BigInt(selection.budgetLimitWei)) fail(422, 'NETWORK_BUDGET_NOT_ENFORCEABLE')
  if (BigInt(b.limits.totalBudgetWei) > BigInt(b.deployment.totalBudgetWei) || BigInt(b.remainingWei) !== BigInt(b.limits.totalBudgetWei) - finalized - reserved || b.overcommitted) fail(503, 'NETWORK_BUDGET_MISMATCH')
  if (inspection.runtime.halt || inspection.runtime.intakePaused || inspection.runtime.dispatchPaused || inspection.runtime.unknownAttempts !== '0') fail(422, 'NETWORK_RUNTIME_BLOCKED')
  if (idle && (reserved !== 0n || inspection.runtime.queueSize !== 0 || inspection.runtime.signedAttempts !== '0' || inspection.nonce !== inspection.latestNonce)) fail(422, 'NETWORK_ENVIRONMENT_BUSY')
  if (b.payer !== environment.payer || inspection.policy.configDigest !== environment.policyDigest) fail(409, 'NETWORK_POLICY_MISMATCH')
  return String(ceiling)
}

export class NetworkBenchmarkRunner {
  private readonly environments = new Map<string, NetworkEnvironment>()
  private readonly adapters = new Map<string, NetworkAdapter>()
  private readonly jobs = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private readonly owner = randomUUID()
  private configError: string | null = null
  private journalValue: NetworkJournal | undefined
  private closing = false
  constructor(private readonly options: NetworkBenchmarkOptions) {
    if (!options.configPath) return
    try {
      const config = networkConfiguration.parse(parseExactJson(readBounded(options.configPath, 1048576), 1048576))
      for (const e of config.environments) this.environments.set(e.id, e)
    } catch { this.configError = 'NETWORK_CONFIGURATION_INVALID' }
  }
  private get journal() {
    if (!this.journalValue) this.journalValue = new NetworkJournal(this.options.directory)
    return this.journalValue
  }
  capabilities(): NetworkCapability[] {
    const items: NetworkCapability[] = [...this.environments.values()].map((e) => ({ configId: e.id, label: e.label, source: e.source, state: e.enabled ? 'CONFIGURED' : 'DISABLED', reasonCodes: e.enabled ? [] : ['NETWORK_DISABLED'], presets: ['blobbus_v1'], maxBudgetWei: e.maxBudgetWei, allowSpend: e.allowSpend, workloads: e.workloads.map((w) => ({ workloadId: w.id, label: w.label, sha256: w.sha256 })) }))
    for (const source of ['LOCAL_EL_CL', 'TESTNET'] as const) if (!items.some((e) => e.source === source)) items.push({ configId: null, label: source === 'LOCAL_EL_CL' ? 'Local EL + CL' : 'Testnet', source, state: 'DISABLED', reasonCodes: [this.configError ?? 'NETWORK_NOT_CONFIGURED'], presets: ['blobbus_v1'], maxBudgetWei: null, allowSpend: false, workloads: [] })
    return items
  }
  private environment(selection: NetworkSelection) {
    const e = this.environments.get(selection.configId)
    if (!e || e.source !== selection.source) fail(503, this.configError ?? 'NETWORK_NOT_CONFIGURED')
    if (!e.enabled) fail(503, 'NETWORK_DISABLED')
    if (!e.allowSpend || !selection.allowSpend) fail(422, 'NETWORK_SPEND_NOT_AUTHORIZED')
    if (!e.workloads.some((w) => w.id === selection.workloadId)) fail(400, 'NETWORK_WORKLOAD_NOT_FOUND')
    if (this.options.researchComparison && e.source !== 'LOCAL_EL_CL') fail(422, 'NETWORK_COMPARISON_REQUIRES_LOCAL_DISPOSABLE')
    return e
  }
  private adapter(e: NetworkEnvironment) {
    let a = this.adapters.get(e.id)
    if (!a) { a = this.options.adapterFactory?.(e, this.options.manifest) ?? new HttpNetworkAdapter(e, this.options.manifest); this.adapters.set(e.id, a) }
    return a
  }
  private validateResearch(signal?: AbortSignal) {
    const research = this.options.researchComparison
    return research ? networkWait(() => research.validate(), signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)) : Promise.resolve()
  }
  private authorized(run: StoredRun, actor: NetworkActor) {
    z.uuid().parse(actor.userId)
    if (run.view.actorId !== actor.userId && !actor.canManageOtherRuns) fail(404, 'NETWORK_RUN_NOT_FOUND')
    if (run.view.appId !== this.options.manifest.appId || run.view.manifestDigest !== this.options.manifest.digest) fail(404, 'NETWORK_RUN_NOT_FOUND')
    return run
  }
  async preflight(input: unknown, actor: NetworkActor): Promise<NetworkPreflight> {
    z.uuid().parse(actor.userId)
    const selection = networkSelection.parse(input)
    const timeoutMs = Math.max(1, Math.min(90000, this.options.preflightTimeoutMs ?? 90000))
    const deadline = Date.now() + timeoutMs
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new NetworkBenchmarkError(503, 'NETWORK_PREFLIGHT_TIMEOUT')), timeoutMs)
    const signal = timeout.signal
    const view: NetworkPreflight = { reviewId: randomUUID(), reviewSha256: '', selection, observedAt: iso(), expiresAt: iso(), startAllowed: false, reasonCodes: [], workloadSha256: null, expectedEvents: 0, durationMs: null, warmupMs: null, seed: null, policyDigest: null, chainId: null, registry: null, genesisHash: null, activeFork: null, upperEstimateWei: null, enforceableCeilingWei: null, possibleTransports: [], provenance: 'LIVE_PREFLIGHT_NO_PUBLICATION' }
    try {
      const e = this.environment(selection), a = this.adapter(e), w = e.workloads.find((v) => v.id === selection.workloadId)!
      await this.validateResearch(signal)
      const maximumBytes = this.options.researchComparison ? 128 * 1024 * 1024 : 8 * 1024 * 1024
      const bytes = readBounded(w.file, maximumBytes)
      if (fileSha(bytes) !== w.sha256) fail(409, 'NETWORK_WORKLOAD_CHANGED')
      const workload = (this.options.researchComparison ? researchNetworkWorkload : networkWorkload).parse(parseExactJson(bytes, maximumBytes))
      Object.assign(view, { workloadSha256: w.sha256, expectedEvents: workload.events.length, durationMs: workload.durationMs, warmupMs: workload.warmupMs, seed: workload.seed, chainId: String(this.options.manifest.domain.chainId), registry: this.options.manifest.domain.verifyingContract, policyDigest: e.policyDigest })
      const inspection = await networkWait(() => a.inspect(actor.session, signal), signal)
      view.enforceableCeilingWei = enforceNetworkBudget(inspection, selection, e, true)
      const estimated = await networkWait(() => a.estimate(workload, inspection, signal), signal)
      Object.assign(view, { genesisHash: inspection.genesisHash, activeFork: 'electra', upperEstimateWei: estimated.upperEstimateWei, possibleTransports: estimated.possibleTransports })
      if (BigInt(estimated.upperEstimateWei) > BigInt(inspection.budget.remainingWei)) fail(422, 'NETWORK_BUDGET_INSUFFICIENT')
      for (const id of estimated.eventIds) if (await networkWait(() => a.isKnown(id, signal), signal)) fail(409, 'NETWORK_WORKLOAD_ALREADY_USED')
      if (Date.now() >= deadline || signal.aborted) fail(503, 'NETWORK_PREFLIGHT_TIMEOUT')
      view.startAllowed = true
      view.observedAt = iso()
      view.expiresAt = new Date(Date.now() + 60000).toISOString()
      view.reviewSha256 = sha({ ...view, reviewSha256: undefined })
      this.journal.saveReview({ view, actorId: actor.userId, configDigest: sha(e), workload, eventIds: estimated.eventIds, inspection })
      if (Date.now() >= deadline || signal.aborted) fail(503, 'NETWORK_PREFLIGHT_TIMEOUT')
    } catch (error) {
      view.startAllowed = false
      view.reasonCodes = [Date.now() >= deadline || signal.aborted ? 'NETWORK_PREFLIGHT_TIMEOUT' : safeNetworkCode(error)]
      view.observedAt = iso()
      view.expiresAt = new Date(Date.now() + 60000).toISOString()
      view.reviewSha256 = sha({ ...view, reviewSha256: undefined })
    } finally { clearTimeout(timer) }
    return view
  }
  async start(input: unknown, idempotencyKey: string, actor: NetworkActor): Promise<NetworkRunView> {
    if (this.closing) fail(503, 'NETWORK_RUNNER_CLOSING')
    const timeoutMs = Math.max(1, Math.min(90000, this.options.startTimeoutMs ?? 90000))
    const deadline = Date.now() + timeoutMs
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new NetworkBenchmarkError(503, 'NETWORK_START_TIMEOUT')), timeoutMs)
    const signal = timeout.signal
    try {
      const body = networkStart.parse(input), key = z.uuid().parse(idempotencyKey)
      z.uuid().parse(actor.userId)
      const digest = sha(body)
      const replay = this.journal.command(actor.userId, 'START', key, digest)
      if (replay) return this.get(replay, actor)
      const review = this.journal.review(body.reviewId, actor.userId)
      if (!review || !review.view.startAllowed || review.view.reviewSha256 !== body.reviewSha256 || sha(review.view.selection) !== sha(body.selection) || Date.parse(review.view.expiresAt) < Date.now()) fail(409, 'STALE_DRY_RUN')
      const e = this.environment(body.selection)
      await this.validateResearch(signal)
      if (sha(e) !== review.configDigest) fail(409, 'STALE_DRY_RUN')
      const a = this.adapter(e), inspection = await networkWait(() => a.inspect(actor.session, signal), signal)
      const ceiling = enforceNetworkBudget(inspection, body.selection, e, true)
      if (inspection.nonce !== review.inspection.nonce || inspection.budget.finalizedWei !== review.inspection.budget.finalizedWei || inspection.policy.configDigest !== review.inspection.policy.configDigest || ceiling !== review.view.enforceableCeilingWei) fail(409, 'STALE_DRY_RUN')
      for (const id of review.eventIds) if (await networkWait(() => a.isKnown(id, signal), signal)) fail(409, 'NETWORK_WORKLOAD_ALREADY_USED')
      if (Date.now() >= deadline || signal.aborted) fail(503, 'NETWORK_START_TIMEOUT')
      if (Date.parse(review.view.expiresAt) < Date.now()) fail(409, 'STALE_DRY_RUN')
      if (this.closing) fail(503, 'NETWORK_RUNNER_CLOSING')
      const now = Date.now(), runId = randomUUID(), manifest = this.options.manifest
      const run: StoredRun = {
        configDigest: sha(e), workload: review.workload,
        baseline: { firstBlock: inspection.headNumber, firstNonce: inspection.nonce, finalizedWei: inspection.budget.finalizedWei, ceilingWei: ceiling },
        admissionDeadline: now + review.workload.durationMs,
        observationDeadline: now + review.workload.durationMs + e.drainTimeoutMs,
        events: review.eventIds.map((id) => ({ eventId: id, admission: 'PENDING', attempts: 0, offeredAt: null, acceptedAt: null, errorCode: null })),
        view: { kind: 'NETWORK_EXECUTION', runId, actorId: actor.userId, appId: manifest.appId, source: e.source, environment: e.source === 'TESTNET' ? 'TESTNET' : 'DEVNET', provenance: 'OBSERVED_NETWORK', selection: body.selection, workloadSha256: review.view.workloadSha256!, releaseCommit: e.releaseCommit, policyDigest: e.policyDigest, manifestDigest: manifest.digest, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, genesisHash: inspection.genesisHash, activeFork: 'electra', seed: review.workload.seed, createdAt: new Date(now).toISOString(), startedAt: null, finishedAt: null, lifecycle: 'PREPARING', completeness: 'UNRESOLVED', phase: 'ADMITTING', needsResume: false, errorCode: null, progress: { planned: review.workload.events.length, offered: 0, accepted: 0, rejected: 0, unknownAdmissions: 0, included: 0, finalized: 0, verifiedAvailable: 0, censored: review.workload.events.length, applied: null, finalizedWei: '0', provisionalWei: '0', upperReservedWei: '0', paidRevertedTransactions: 0, paidTransactions: 0, elapsedMs: 0 }, receipts: [], limitations: ['Production publisher policy blobbus_v1; simulation baseline policies are separate.', 'Business application effects and consumer latency are not observed by this network runner.', 'One immutable signed workload may be admitted only once per configured environment.', 'Estimates are conservative singleton upper bounds; paid costs come from canonical receipts.', 'Paid cost covers every transaction of the dedicated payer in the observation window. The exact event membership of every Registry call is not verified; additional traffic from the same payer prevents exact workload cost attribution.'], resultSha256: null },
      }
      if (this.options.researchComparison) {
        const { preset, profileSha256 } = this.options.researchComparison
        run.view.researchComparison = { preset, profileSha256 }
        run.view.limitations[0] = `Isolated research dispatcher ${preset}; the public admission policy remains pinned separately.`
      }
      const selected = this.journal.create(run, actor.userId, key, digest)
      // A slow durable commit may cross the deadline. Keep the command for
      // idempotent recovery, but never schedule a late automatic admission.
      if (Date.now() >= deadline || signal.aborted) fail(503, 'NETWORK_START_TIMEOUT')
      if (this.closing) fail(503, 'NETWORK_RUNNER_CLOSING')
      this.wake(selected, actor)
      return this.get(selected, actor)
    } catch (error) {
      if (Date.now() >= deadline || signal.aborted) fail(503, 'NETWORK_START_TIMEOUT')
      throw error
    } finally { clearTimeout(timer) }
  }
  get(runId: string, actor: NetworkActor): NetworkRunView {
    const r = this.authorized(this.journal.read(z.uuid().parse(runId)), actor)
    const view = structuredClone(r.view)
    view.needsResume = !this.jobs.has(runId) && (!terminal(view) || view.completeness === 'UNRESOLVED')
    if (this.journal.stopped(runId) && !terminal(view)) view.lifecycle = 'STOPPING'
    return view
  }
  list(actor: NetworkActor) {
    return this.journal.list().filter((r) => r.view.appId === this.options.manifest.appId && r.view.manifestDigest === this.options.manifest.digest && (actor.canManageOtherRuns || r.view.actorId === actor.userId)).map((r) => this.get(r.view.runId, actor))
  }
  resultHistory(runId: string, actor: NetworkActor): NetworkRunView[] {
    this.authorized(this.journal.read(z.uuid().parse(runId)), actor)
    return this.journal.history(runId)
  }
  stop(runId: string, idempotencyKey: string, reason: string, actor: NetworkActor) {
    this.authorized(this.journal.read(z.uuid().parse(runId)), actor)
    const key = z.uuid().parse(idempotencyKey), why = z.string().trim().min(1).max(500).parse(reason)
    const alreadyStopped = this.journal.stopped(runId)
    if (!this.journal.stop(runId, actor.userId, key, sha({ runId, reason: why }))) return this.get(runId, actor)
    const job = this.jobs.get(runId)
    if (job && !alreadyStopped) {
      // Interrupt a potentially long scan/admission read before beginning the
      // bounded drain. UNKNOWN publication remains durable and is reconciled.
      job.controller.abort()
      void job.done.then(() => {
        try { this.wake(runId, actor) } catch { /* Durable stop can be resumed after a storage outage. */ }
      }, () => {})
    } else this.wake(runId, actor)
    return this.get(runId, actor)
  }
  async resume(runId: string, idempotencyKey: string, actor: NetworkActor) {
    if (this.closing) fail(503, 'NETWORK_RUNNER_CLOSING')
    const id = z.uuid().parse(runId), key = z.uuid().parse(idempotencyKey)
    z.uuid().parse(actor.userId)
    const digest = sha({ runId: id })
    const replay = this.journal.command(actor.userId, 'RESUME', key, digest)
    if (replay) return this.get(replay, actor)
    const run = this.authorized(this.journal.read(id), actor)
    // Commit authorization of exactly this action before waking a worker. A
    // replay never creates another observation window, including after crash.
    if (!this.journal.resume(id, actor.userId, key, digest)) return this.get(id, actor)
    if (terminal(run.view) && run.view.completeness !== 'UNRESOLVED') return this.get(runId, actor)
    this.wake(id, actor)
    return this.get(id, actor)
  }
  private wake(runId: string, actor: NetworkActor) {
    if (this.closing || this.jobs.has(runId) || !this.journal.claim(runId, this.owner)) return
    const controller = new AbortController()
    const done = Promise.resolve().then(() => this.work(runId, actor, controller.signal)).finally(() => { this.journal.release(runId, this.owner); this.jobs.delete(runId) })
    this.jobs.set(runId, { controller, done })
  }
  private counters(run: StoredRun) {
    const p = run.view.progress
    p.offered = run.events.filter((e) => e.offeredAt !== null).length
    p.accepted = run.events.filter((e) => e.admission === 'ACCEPTED').length
    p.rejected = run.events.filter((e) => e.admission === 'REJECTED').length
    p.unknownAdmissions = run.events.filter((e) => e.admission === 'UNKNOWN').length
    p.elapsedMs = Math.max(0, Date.now() - Date.parse(run.view.createdAt))
    if (this.options.researchComparison) {
      p.uniquePlanned = new Set(run.events.map(e => e.eventId)).size
      p.uniqueOffered = new Set(run.events.filter(e => e.offeredAt !== null).map(e => e.eventId)).size
      p.uniqueAccepted = new Set(run.events.filter(e => e.admission === 'ACCEPTED').map(e => e.eventId)).size
    }
    p.censored = (p.uniquePlanned ?? p.planned) - p.finalized
    run.view.eventOutcomes = run.events.map((e, i) => ({ ...e, plannedAtMs: run.workload.events[i]!.offerAtMs }))
  }
  private sample(run: StoredRun, sample: NetworkSample) {
    const p = run.view.progress
    run.view.receipts = sample.receipts
    run.view.eventObservations = structuredClone(sample.observations)
    p.included = sample.observations.filter((e) => e.included).length
    p.verifiedAvailable = sample.observations.filter((e) => e.verified && e.available).length
    p.finalized = sample.observations.filter((e) => e.verified && e.available && e.finalized).length
    p.finalizedWei = String(sample.receipts.filter((r) => r.state === 'FINALIZED').reduce((n, r) => n + BigInt(r.actualWei), 0n))
    p.provisionalWei = String(sample.receipts.filter((r) => r.state === 'PROVISIONAL').reduce((n, r) => n + BigInt(r.actualWei), 0n))
    p.upperReservedWei = sample.reservedWei
    p.paidTransactions = sample.receipts.filter((r) => r.state !== 'ORPHANED').length
    p.paidRevertedTransactions = sample.receipts.filter((r) => r.state !== 'ORPHANED' && !r.success).length
    this.counters(run)
    if (sample.contamination) fail(409, 'NETWORK_PAYER_CONTAMINATED')
    if (BigInt(p.finalizedWei) + BigInt(p.provisionalWei) > BigInt(run.baseline.ceilingWei) || BigInt(sample.senderFinalizedDeltaWei) + BigInt(sample.reservedWei) > BigInt(run.baseline.ceilingWei)) fail(503, 'NETWORK_BUDGET_BOUND_BREACHED')
    const unresolved = p.unknownAdmissions > 0 || (p.uniqueAccepted ?? p.accepted) > p.finalized || p.provisionalWei !== '0' || p.upperReservedWei !== '0' || sample.pendingNonce !== sample.latestNonce || sample.senderFinalizedDeltaWei !== p.finalizedWei
    run.view.completeness = unresolved ? 'UNRESOLVED' : p.finalized === (p.uniquePlanned ?? p.planned) ? 'COMPLETE' : 'CENSORED'
  }
  private async work(runId: string, actor: NetworkActor, signal: AbortSignal) {
    let run = this.journal.read(runId)
    const heartbeat = setInterval(() => {
      try { if (!this.journal.heartbeat(runId, this.owner)) this.jobs.get(runId)?.controller.abort() }
      catch { this.jobs.get(runId)?.controller.abort() }
    }, 10000)
    heartbeat.unref()
    try {
      const e = this.environment(run.view.selection), a = this.adapter(e)
      await this.validateResearch(signal)
      if (sha(e) !== run.configDigest) fail(409, 'NETWORK_CONFIGURATION_CHANGED')
      if (terminal(run.view)) {
        if (run.view.completeness !== 'UNRESOLVED') return
        // Reconciliation never reopens an expired/stopped generation window.
        run.admissionDeadline = 0
        run.observationDeadline = Date.now() + e.drainTimeoutMs
      }
      run.view.startedAt ??= iso()
      run.view.finishedAt = null
      run.view.resultSha256 = null
      run.view.lifecycle = this.journal.stopped(runId) ? 'STOPPING' : 'RUNNING'
      this.journal.write(run, this.owner)
      for (;;) {
        signal.throwIfAborted()
        let stop = this.journal.stopped(runId)
        if (stop) {
          run.view.lifecycle = 'STOPPING'
          run.observationDeadline = Math.min(run.observationDeadline, Date.now() + e.drainTimeoutMs)
        }
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, run.observationDeadline - Date.now()))])
        if (!stop && Date.now() < run.admissionDeadline) {
          const faultResearch = /^W[67]-/.test(this.options.researchComparison?.scenario ?? '')
          const ready = (v: StoredRun['events'][number], i: number) => ['PENDING', 'UNKNOWN'].includes(v.admission)
            && (v.nextAttemptAt ?? 0) <= Date.now() && Date.now() >= Date.parse(run.view.createdAt) + run.workload.events[i]!.offerAtMs
          // A withheld predecessor must not prevent later scheduled requests
          // (including its own release) from reaching the real publisher.
          const firstOffer = faultResearch ? run.events.findIndex((v, i) => !v.attempts && ready(v, i)) : -1
          const index = faultResearch ? firstOffer >= 0 ? firstOffer : run.events.findIndex(ready)
            : run.events.findIndex((v) => ['PENDING', 'UNKNOWN'].includes(v.admission))
          if (index >= 0 && Date.now() >= Date.parse(run.view.createdAt) + run.workload.events[index]!.offerAtMs) {
            let available = true
            try {
              if (faultResearch && a.assertResearchAdmission) {
                await networkWait(() => a.assertResearchAdmission!(actor.session, run.baseline, requestSignal), requestSignal)
                await this.validateResearch(requestSignal)
              } else {
                const inspection = await networkWait(() => a.inspect(actor.session, requestSignal), requestSignal)
                await this.validateResearch(requestSignal)
                enforceNetworkBudget(inspection, run.view.selection, e, false)
                if (inspection.policy.configDigest !== run.view.policyDigest) fail(409, 'NETWORK_POLICY_MISMATCH')
              }
            } catch (error) {
              if (!faultResearch || (error instanceof NetworkBenchmarkError && !['NETWORK_SOURCE_UNAVAILABLE','NETWORK_READER_UNAVAILABLE'].includes(error.code))) throw error
              available = false; run.view.errorCode = safeNetworkCode(error)
            }
            stop = this.journal.stopped(runId)
            signal.throwIfAborted()
            if (available && !stop && Date.now() < run.admissionDeadline) {
              const event = run.events[index]!
              event.admission = 'UNKNOWN'; event.attempts++; event.offeredAt ??= iso()
              if (faultResearch) event.nextAttemptAt = Date.now() + 1000
              this.counters(run)
              this.journal.write(run, this.owner) // durable UNKNOWN before external side effect
              try {
                const receipt = await networkWait(() => a.submit(run.workload.events[index]!.envelope, requestSignal), requestSignal)
                event.admission = 'ACCEPTED'; event.acceptedAt = receipt.acceptedAt; event.errorCode = null
                if (faultResearch) event.lastResult = receipt.result
              } catch (error) {
                event.errorCode = safeNetworkCode(error)
                if (faultResearch) {
                  event.failureCounts ??= {}
                  event.failureCounts[event.errorCode] = (event.failureCounts[event.errorCode] ?? 0) + 1
                }
                if (error instanceof SubmissionFailure && !error.retryable) event.admission = 'REJECTED'
                else if (faultResearch && error instanceof SubmissionFailure && ['PREDECESSOR_UNKNOWN','RATE_LIMITED','QUEUE_FULL'].includes(error.code)) event.admission = 'PENDING'
              }
              this.counters(run)
              this.journal.write(run, this.owner)
              if (event.admission === 'ACCEPTED' || event.admission === 'REJECTED' || (!faultResearch && event.admission !== 'UNKNOWN')) continue
            }
          }
        }
        signal.throwIfAborted()
        run.view.phase = (stop || Date.now() >= run.admissionDeadline || run.events.every((v) => !['PENDING', 'UNKNOWN'].includes(v.admission))) ? 'RECONCILING' : 'ADMITTING'
        for (const event of run.events) if (event.admission === 'UNKNOWN' && await networkWait(() => a.admission(event.eventId, requestSignal), requestSignal)) event.admission = 'ACCEPTED'
        try {
          const sample = await networkWait(() => a.observe(actor.session, run.baseline, [...new Set(run.events.filter((v) => v.offeredAt !== null).map((v) => v.eventId))], run.view.receipts, requestSignal), requestSignal)
          await this.validateResearch(requestSignal)
          this.sample(run, sample)
          run.view.errorCode = null
        } catch (error) {
          run.view.errorCode = Date.now() >= run.observationDeadline ? 'NETWORK_OBSERVATION_TIMEOUT' : safeNetworkCode(error)
          run.view.completeness = 'UNRESOLVED'
          if (error instanceof NetworkBenchmarkError && ['NETWORK_PAYER_CONTAMINATED', 'NETWORK_BUDGET_BOUND_BREACHED', 'NETWORK_FINALIZED_HISTORY_CONFLICT', 'NETWORK_FINALITY_MISMATCH'].includes(error.code)) throw error
        }
        signal.throwIfAborted()
        this.counters(run)
        this.journal.write(run, this.owner)
        if ((!this.options.researchComparison && run.view.phase === 'RECONCILING' && run.view.completeness !== 'UNRESOLVED') || Date.now() >= run.observationDeadline) break
        await sleep(e.pollIntervalMs, undefined, { signal })
      }
      run.view.lifecycle = this.journal.stopped(runId) ? 'STOPPED' : 'COMPLETED'
      run.view.phase = 'FINISHED'; run.view.finishedAt = iso()
      run.view.resultSha256 = sha({ ...run.view, resultSha256: null, needsResume: false })
      this.journal.write(run, this.owner)
    } catch (error) {
      if (signal.aborted) return // leave a durable resumable command; no fabricated outcome
      run = this.journal.read(runId)
      run.view.lifecycle = 'FAILED'; run.view.completeness = 'UNRESOLVED'; run.view.phase = 'FINISHED'; run.view.finishedAt = iso(); run.view.errorCode = Date.now() >= run.observationDeadline ? 'NETWORK_OBSERVATION_TIMEOUT' : safeNetworkCode(error)
      this.counters(run)
      run.view.resultSha256 = sha({ ...run.view, resultSha256: null, needsResume: false })
      try { this.journal.write(run, this.owner) } catch { /* A newer lease owns reconciliation. */ }
    } finally { clearInterval(heartbeat) }
  }
  async close() {
    this.closing = true
    for (const job of this.jobs.values()) job.controller.abort()
    await Promise.allSettled([...this.jobs.values()].map((j) => j.done))
    this.journalValue?.close()
    this.journalValue = undefined
  }
}
