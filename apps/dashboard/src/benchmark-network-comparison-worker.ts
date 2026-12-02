import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { SubmissionFailure } from '@blobbus/sdk'
import { enforceNetworkBudget, type NetworkBenchmarkOptions } from './benchmark-network.js'
import { networkWait, safeNetworkCode, type NetworkAdapter, type NetworkBaseline, type NetworkInspection } from './benchmark-network-adapter.js'
import { IncrementalNetworkComparisonAdapter, type ComparisonIncrementalSample, type ComparisonObservationCheckpoint, type ComparisonPreparedEvent } from './benchmark-network-comparison-adapter.js'
import { ComparisonJournal, type ComparisonLease, type ComparisonRequest, type ComparisonReview, type ComparisonRun } from './benchmark-network-comparison-journal.js'
import { NetworkBenchmarkError, networkConfiguration, networkSelection, networkStart, researchNetworkWorkload,
  type NetworkActor, type NetworkEnvironment, type NetworkPreflight, type NetworkRunView, type NetworkSelection, type NetworkWorkload } from './benchmark-network-config.js'

export interface ComparisonNetworkAdapter extends NetworkAdapter {
  prepareEvent(envelope: NetworkWorkload['events'][number]['envelope'], inspection: NetworkInspection, signal?: AbortSignal): Promise<ComparisonPreparedEvent>
  observeIncremental(session: string, baseline: NetworkBaseline, ids: string[], checkpoint: ComparisonObservationCheckpoint | null, signal?: AbortSignal): Promise<ComparisonIncrementalSample>
}
export interface ComparisonPreparationProgress {
  reviewId: string
  phase: 'PREPARING' | 'CHECKING' | 'START_CHECKING' | 'READY'
  prepared: number
  checked: number
  startChecked: number
  total: number
}
export interface ResearchNetworkComparisonOptions extends Omit<NetworkBenchmarkOptions, 'adapterFactory' | 'researchComparison'> {
  researchComparison: NonNullable<NetworkBenchmarkOptions['researchComparison']> & { scenario: string }
  adapterFactory?: (e: NetworkEnvironment, m: NetworkBenchmarkOptions['manifest']) => ComparisonNetworkAdapter
  onPreparationProgress?: (progress: Readonly<ComparisonPreparationProgress>) => void
  // Explicit code-level clock for deterministic crash/window tests. Neither the
  // HTTP selection nor the comparison profile can alter the registered horizon.
  clock?: { now: () => number; sleep: (ms: number, signal: AbortSignal) => Promise<void> }
}
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function fail(status: number, code: string): never { throw new NetworkBenchmarkError(status, code) }
const terminal = (view: NetworkRunView) => ['COMPLETED', 'FAILED', 'STOPPED'].includes(view.lifecycle)
const fatal = new Set(['NETWORK_PAYER_CONTAMINATED', 'NETWORK_BUDGET_BOUND_BREACHED', 'NETWORK_FINALIZED_HISTORY_CONFLICT',
  'NETWORK_FINALITY_MISMATCH', 'NETWORK_CONFIGURATION_CHANGED', 'NETWORK_POLICY_MISMATCH', 'NETWORK_BUDGET_MISMATCH',
  'NETWORK_OBSERVATION_CURSOR_MISMATCH', 'NETWORK_OBSERVATION_INVALID', 'NETWORK_RUN_LEASE_LOST', 'NETWORK_COMPARISON_PROFILE_UNAVAILABLE',
  'NETWORK_BUDGET_LEDGER_MISMATCH', 'NETWORK_RPC_CONTRADICTION'])
const inspectionIdentity = (inspection: NetworkInspection) => ({ genesis: inspection.genesisHash, nonce: inspection.nonce,
  latestNonce: inspection.latestNonce, finalizedWei: inspection.budget.finalizedWei, reservedWei: inspection.budget.reservedWei,
  deployment: inspection.budget.deployment, limits: inspection.budget.limits, policy: inspection.policy.configDigest })

// This runner is only constructed by the private, pinned comparison driver. Its
// ordinary get/list path is O(1) in workload length while a run is live. Complete
// event/receipt arrays are materialized once at terminal export, not per offer.
export class ResearchNetworkComparisonWorker {
  private readonly environments = new Map<string, NetworkEnvironment>()
  private readonly adapters = new Map<string, ComparisonNetworkAdapter>()
  private readonly owner = randomUUID()
  private readonly jobs = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private readonly operations = new Map<AbortController, Promise<unknown>>()
  private readonly now: () => number
  private readonly wait: (ms: number, signal: AbortSignal) => Promise<void>
  private journalValue: ComparisonJournal | undefined
  private closing = false
  constructor(private readonly options: ResearchNetworkComparisonOptions) {
    const research = options.researchComparison
    if (!research || !/^[a-f0-9]{64}$/.test(research.profileSha256) || !/^W[12467]-[A-Za-z0-9-]+$/.test(research.scenario)) fail(422, 'NETWORK_PRIVATE_COMPARISON_REQUIRED')
    if (!options.configPath || options.manifest.domain.chainId === 1n) fail(422, 'NETWORK_PRIVATE_COMPARISON_REQUIRED')
    const configuration = networkConfiguration.parse(parseExactJson(readBounded(options.configPath, 1048576), 1048576))
    for (const environment of configuration.environments) this.environments.set(environment.id, environment)
    this.now = options.clock?.now ?? Date.now
    this.wait = options.clock?.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }))
  }
  private get journal() { return this.journalValue ??= new ComparisonJournal(this.options.directory) }
  private environment(selection: NetworkSelection) {
    const e = this.environments.get(selection.configId)
    if (!e || e.source !== selection.source) fail(503, 'NETWORK_NOT_CONFIGURED')
    if (!e.enabled) fail(503, 'NETWORK_DISABLED')
    if (!e.allowSpend || !selection.allowSpend) fail(422, 'NETWORK_SPEND_NOT_AUTHORIZED')
    if (e.source !== 'LOCAL_EL_CL' || e.drainTimeoutMs !== 600000 || !e.dedicatedPayer ||
        [e.publisherOrigin, e.readerOrigin].some(origin => !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname))) fail(422, 'NETWORK_PRIVATE_COMPARISON_REQUIRED')
    if (!e.workloads.some(w => w.id === selection.workloadId)) fail(400, 'NETWORK_WORKLOAD_NOT_FOUND')
    return e
  }
  private adapter(environment: NetworkEnvironment) {
    let adapter = this.adapters.get(environment.id)
    if (!adapter) {
      adapter = this.options.adapterFactory?.(environment, this.options.manifest) ?? new IncrementalNetworkComparisonAdapter(environment, this.options.manifest, this.options.researchComparison)
      this.adapters.set(environment.id, adapter)
    }
    if (typeof adapter.prepareEvent !== 'function' || typeof adapter.observeIncremental !== 'function') fail(422, 'NETWORK_INCREMENTAL_OBSERVATION_REQUIRED')
    return adapter
  }
  private async validate(signal: AbortSignal) {
    try { await networkWait(() => this.options.researchComparison.validate(), AbortSignal.any([signal, AbortSignal.timeout(10000)])) }
    catch (error) { if (signal.aborted) throw error; fail(503, 'NETWORK_COMPARISON_PROFILE_UNAVAILABLE') }
  }
  private authorized(run: ComparisonRun, actor: NetworkActor) {
    z.uuid().parse(actor.userId)
    if (run.view.actorId !== actor.userId && !actor.canManageOtherRuns || run.view.appId !== this.options.manifest.appId ||
        run.view.manifestDigest !== this.options.manifest.digest || run.view.researchComparison?.profileSha256 !== this.options.researchComparison.profileSha256 ||
        run.view.researchComparison.preset !== this.options.researchComparison.preset) fail(404, 'NETWORK_RUN_NOT_FOUND')
    return run
  }
  private operation<T>(timeoutMs: number, code: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closing) fail(503, 'NETWORK_RUNNER_CLOSING')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new NetworkBenchmarkError(503, code)), timeoutMs)
    const done = Promise.resolve().then(() => work(controller.signal)).finally(() => { clearTimeout(timer); this.operations.delete(controller) })
    this.operations.set(controller, done)
    return done
  }
  private progress(review: ComparisonReview, phase: ComparisonPreparationProgress['phase']) {
    try { this.options.onPreparationProgress?.({ reviewId: review.view.reviewId, phase, prepared: review.prepared,
      checked: review.checked, startChecked: review.startChecked, total: review.view.expectedEvents }) } catch { /* Progress UI cannot alter admission authorization. */ }
  }
  preparationProgress(reviewId: string, actor: NetworkActor): ComparisonPreparationProgress {
    const review = this.journal.review(z.uuid().parse(reviewId), z.uuid().parse(actor.userId))
    if (!review) fail(404, 'NETWORK_REVIEW_NOT_FOUND')
    return { reviewId, phase: review.view.startAllowed ? 'READY' : review.prepared < review.view.expectedEvents ? 'PREPARING' : 'CHECKING',
      prepared: review.prepared, checked: review.checked, startChecked: review.startChecked, total: review.view.expectedEvents }
  }
  preflight(input: unknown, actor: NetworkActor): Promise<NetworkPreflight> {
    const timeout = Math.max(1, Math.min(7200000, this.options.preflightTimeoutMs ?? 1800000))
    return this.operation(timeout, 'NETWORK_PREFLIGHT_TIMEOUT', async signal => {
      z.uuid().parse(actor.userId)
      const selection = networkSelection.parse(input), at = new Date(this.now()).toISOString()
      let view: NetworkPreflight = { reviewId: randomUUID(), reviewSha256: '', selection, observedAt: at, expiresAt: at,
        startAllowed: false, reasonCodes: [], workloadSha256: null, expectedEvents: 0, durationMs: null, warmupMs: null, seed: null,
        policyDigest: null, chainId: null, registry: null, genesisHash: null, activeFork: null, upperEstimateWei: null,
        enforceableCeilingWei: null, possibleTransports: [], provenance: 'LIVE_PREFLIGHT_NO_PUBLICATION' }
      let review: ComparisonReview | null = null, lease: ComparisonLease | null = null
      try {
        const environment = this.environment(selection), adapter = this.adapter(environment)
        await this.validate(signal)
        const config = environment.workloads.find(w => w.id === selection.workloadId)!
        const bytes = readBounded(config.file, 128 * 1024 * 1024)
        if (createHash('sha256').update(bytes).digest('hex') !== config.sha256) fail(409, 'NETWORK_WORKLOAD_CHANGED')
        const workload = researchNetworkWorkload.parse(parseExactJson(bytes, 128 * 1024 * 1024))
        if (workload.durationMs !== 1920000 || workload.warmupMs !== 120000 || workload.research.scenario !== this.options.researchComparison.scenario) fail(422, 'NETWORK_COMPARISON_TIMELINE_MISMATCH')
        const inspection = await networkWait(() => adapter.inspect(actor.session, signal), signal)
        const ceiling = enforceNetworkBudget(inspection, selection, environment, true)
        const fingerprint = sha({ selection, config: sha(environment), workload: config.sha256, profile: this.options.researchComparison.profileSha256,
          manifest: this.options.manifest.digest, identity: inspectionIdentity(inspection) })
        review = this.journal.latestReview(actor.userId, fingerprint)
        if (review?.view.startAllowed && Date.parse(review.view.expiresAt) >= this.now()) return structuredClone(review.view)
        if (review?.view.startAllowed) review = null // preserve an expired review; do not rewrite its evidence
        if (!review) {
          Object.assign(view, { workloadSha256: config.sha256, expectedEvents: workload.events.length, durationMs: workload.durationMs,
            warmupMs: workload.warmupMs, seed: workload.seed, policyDigest: environment.policyDigest, chainId: String(this.options.manifest.domain.chainId),
            registry: this.options.manifest.domain.verifyingContract, genesisHash: inspection.genesisHash, activeFork: 'electra', enforceableCeilingWei: ceiling })
          const metadata = { version: workload.version, seed: workload.seed, durationMs: workload.durationMs, warmupMs: workload.warmupMs, research: workload.research }
          review = { view, fingerprint, actorId: actor.userId, configDigest: sha(environment), workloadSha: config.sha256, metadata, inspection,
            prepared: 0, checked: 0, startChecked: 0, upperWei: '0', transports: [] }
          this.journal.createReview(review, workload)
        }
        view = review.view
        lease = this.journal.claimReview(view.reviewId, this.owner, this.now())
        if (!lease) fail(409, 'NETWORK_PREFLIGHT_BUSY')
        this.progress(review, 'PREPARING')
        while (review.prepared < view.expectedEvents || review.checked < view.expectedEvents) {
          signal.throwIfAborted()
          if (!this.journal.heartbeat(view.reviewId, lease, this.now(), true)) fail(409, 'NETWORK_RUN_LEASE_LOST')
          if (review.checked < review.prepared) {
            const ordinal = review.checked, prepared = this.journal.preparation(view.reviewId, ordinal)
            if (await networkWait(() => adapter.isKnown(prepared.eventId, signal), signal)) fail(409, 'NETWORK_WORKLOAD_ALREADY_USED')
            this.journal.checked(review, ordinal, lease, this.now())
          } else {
            const ordinal = review.prepared, item = this.journal.input(review.workloadSha, ordinal)
            const prepared = await networkWait(() => adapter.prepareEvent(item.envelope, review!.inspection, signal), signal)
            this.journal.prepare(review, ordinal, prepared, lease, this.now())
          }
          if (review.checked % 64 === 0) this.progress(review, review.prepared === view.expectedEvents ? 'CHECKING' : 'PREPARING')
        }
        const fresh = await networkWait(() => adapter.inspect(actor.session, signal), signal)
        if (enforceNetworkBudget(fresh, selection, environment, true) !== ceiling || sha(inspectionIdentity(fresh)) !== sha(inspectionIdentity(review.inspection))) fail(409, 'STALE_DRY_RUN')
        if (BigInt(review.upperWei) > BigInt(fresh.budget.remainingWei)) fail(422, 'NETWORK_BUDGET_INSUFFICIENT')
        await this.validate(signal)
        signal.throwIfAborted()
        Object.assign(view, { startAllowed: true, reasonCodes: [], upperEstimateWei: review.upperWei, possibleTransports: review.transports,
          observedAt: new Date(this.now()).toISOString(), expiresAt: new Date(this.now() + 60000).toISOString() })
        view.reviewSha256 = sha({ ...view, reviewSha256: undefined })
        this.journal.saveReview(review, lease, this.now())
        this.progress(review, 'READY')
        return structuredClone(view)
      } catch (error) {
        view.startAllowed = false; view.reasonCodes = [safeNetworkCode(signal.aborted ? signal.reason : error)]
        view.observedAt = new Date(this.now()).toISOString(); view.expiresAt = view.observedAt
        view.reviewSha256 = sha({ ...view, reviewSha256: undefined })
        if (review && lease) { try { this.journal.saveReview(review, lease, this.now()) } catch { /* Its existing cursor remains durable. */ } }
        return structuredClone(view)
      } finally { if (review && lease) this.journal.release(review.view.reviewId, lease, true) }
    })
  }
  start(input: unknown, idempotencyKey: string, actor: NetworkActor): Promise<NetworkRunView> {
    const timeout = Math.max(1, Math.min(7200000, this.options.startTimeoutMs ?? 1800000))
    return this.operation(timeout, 'NETWORK_START_TIMEOUT', async signal => {
      const body = networkStart.parse(input), key = z.uuid().parse(idempotencyKey), actorId = z.uuid().parse(actor.userId), digest = sha(body)
      const replay = this.journal.command(actorId, 'START', key, digest)
      if (replay) return this.get(replay, actor)
      const review = this.journal.review(body.reviewId, actorId)
      if (!review || !review.view.startAllowed || review.view.reviewSha256 !== body.reviewSha256 || sha(review.view.selection) !== sha(body.selection) ||
          Date.parse(review.view.expiresAt) < this.now() && !this.journal.startPending(actorId, digest, body.reviewId)) fail(409, 'STALE_DRY_RUN')
      const environment = this.environment(body.selection), adapter = this.adapter(environment)
      if (sha(environment) !== review.configDigest) fail(409, 'STALE_DRY_RUN')
      const lease = this.journal.claimReview(review.view.reviewId, this.owner, this.now())
      if (!lease) fail(409, 'NETWORK_PREFLIGHT_BUSY')
      try {
        this.journal.beginStart(actorId, key, digest, review.view.reviewId)
        await this.validate(signal)
        this.progress(review, 'START_CHECKING')
        while (review.startChecked < review.view.expectedEvents) {
          signal.throwIfAborted()
          if (!this.journal.heartbeat(review.view.reviewId, lease, this.now(), true)) fail(409, 'NETWORK_RUN_LEASE_LOST')
          const ordinal = review.startChecked, prepared = this.journal.preparation(review.view.reviewId, ordinal)
          if (await networkWait(() => adapter.isKnown(prepared.eventId, signal), signal)) fail(409, 'NETWORK_WORKLOAD_ALREADY_USED')
          this.journal.checked(review, ordinal, lease, this.now(), true)
          if (review.startChecked % 64 === 0) this.progress(review, 'START_CHECKING')
        }
        const inspection = await networkWait(() => adapter.inspect(actor.session, signal), signal)
        const ceiling = enforceNetworkBudget(inspection, body.selection, environment, true)
        if (ceiling !== review.view.enforceableCeilingWei || sha(inspectionIdentity(inspection)) !== sha(inspectionIdentity(review.inspection))) fail(409, 'STALE_DRY_RUN')
        await this.validate(signal)
        signal.throwIfAborted()
        const now = this.now(), manifest = this.options.manifest
        const run: ComparisonRun = {
          configDigest: sha(environment), reviewId: review.view.reviewId,
          baseline: { firstBlock: inspection.headNumber, firstNonce: inspection.nonce, finalizedWei: inspection.budget.finalizedWei, ceilingWei: ceiling },
          initial: { genesisHash: inspection.genesisHash, headHash: inspection.headHash, headNumber: inspection.headNumber, nonce: inspection.nonce },
          admissionDeadline: now + 1920000, observationDeadline: now + 2520000, checkpoint: null, lastSampleAt: null,
          scanCaughtUp: false, finalityAvailable: false, finalSweepObserved: 0, senderFinalizedDeltaWei: '0', pendingNonce: inspection.nonce, latestNonce: inspection.latestNonce,
          view: { kind: 'NETWORK_EXECUTION', runId: randomUUID(), actorId, appId: manifest.appId, source: 'LOCAL_EL_CL', environment: 'DEVNET', provenance: 'OBSERVED_NETWORK',
            selection: body.selection, workloadSha256: review.workloadSha, releaseCommit: environment.releaseCommit, policyDigest: environment.policyDigest, manifestDigest: manifest.digest,
            chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, genesisHash: inspection.genesisHash, activeFork: 'electra', seed: review.metadata.seed,
            createdAt: new Date(now).toISOString(), startedAt: null, finishedAt: null, lifecycle: 'PREPARING', completeness: 'UNRESOLVED', phase: 'ADMITTING', needsResume: false, errorCode: null,
            progress: { planned: review.view.expectedEvents, uniquePlanned: 0, uniqueOffered: 0, uniqueAccepted: 0, offered: 0, accepted: 0, rejected: 0, unknownAdmissions: 0,
              included: 0, finalized: 0, verifiedAvailable: 0, censored: review.view.expectedEvents, applied: null, finalizedWei: '0', provisionalWei: '0', upperReservedWei: '0',
              paidRevertedTransactions: 0, paidTransactions: 0, elapsedMs: 0 }, receipts: [], resultSha256: null,
            researchComparison: { preset: this.options.researchComparison.preset, profileSha256: this.options.researchComparison.profileSha256 },
            limitations: ['Pinned isolated private comparison; the ordinary interactive runner is unchanged.',
              'The original 120 s warmup, 1800 s steady interval and 600 s drain are immutable, including after restart.',
              'Business application effects and consumer latency are not observed by this network runner.',
              'Singleton upper estimates are advisory; paid cost includes canonical reverted and duplicate payer transactions.',
              'Live views contain incremental counters. Full request outcomes and receipts are included in the immutable terminal result.',
              'A missing final observation sweep or an incomplete chain scan keeps the result UNRESOLVED.'] },
        }
        const id = this.journal.create(run, actorId, key, digest, lease, this.now())
        signal.throwIfAborted()
        this.wake(id, actor)
        return this.get(id, actor)
      } finally { this.journal.release(review.view.reviewId, lease, true) }
    })
  }
  get(runId: string, actor: NetworkActor) {
    const run = this.authorized(this.journal.read(z.uuid().parse(runId)), actor)
    const view = this.journal.view(runId, terminal(run.view))
    view.needsResume = !terminal(view) && !this.jobs.has(runId)
    return view
  }
  initial(runId: string, actor: NetworkActor) {
    return structuredClone(this.authorized(this.journal.read(z.uuid().parse(runId)), actor).initial)
  }
  list(actor: NetworkActor) {
    z.uuid().parse(actor.userId)
    return this.journal.list().filter(run => run.view.appId === this.options.manifest.appId && run.view.manifestDigest === this.options.manifest.digest &&
      (run.view.actorId === actor.userId || actor.canManageOtherRuns)).map(run => this.get(run.view.runId, actor))
  }
  async resume(runId: string, idempotencyKey: string, actor: NetworkActor) {
    if (this.closing) fail(503, 'NETWORK_RUNNER_CLOSING')
    const id = z.uuid().parse(runId), key = z.uuid().parse(idempotencyKey), run = this.authorized(this.journal.read(id), actor)
    if (this.journal.resumeCommand(id, actor.userId, key, sha({ runId: id })) && !terminal(run.view)) this.wake(id, actor)
    return this.get(id, actor)
  }
  private wake(id: string, actor: NetworkActor) {
    if (this.closing || this.jobs.has(id)) return
    const lease = this.journal.claim(id, this.owner, this.now())
    if (!lease) return
    const controller = new AbortController()
    const done = Promise.resolve().then(() => this.work(id, actor, lease, controller.signal)).finally(() => {
      this.journal.release(id, lease); this.jobs.delete(id)
    })
    this.jobs.set(id, { controller, done })
  }
  private requestSignal(signal: AbortSignal, until: number) {
    return AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(10000, until - this.now())))])
  }
  private async offer(id: string, request: ComparisonRequest, actor: NetworkActor, adapter: ComparisonNetworkAdapter,
    lease: ComparisonLease, signal: AbortSignal) {
    const run = this.journal.read(id), requestSignal = this.requestSignal(signal, run.admissionDeadline)
    if (request.admission === 'UNKNOWN' && await networkWait(() => adapter.admission(request.eventId, requestSignal), requestSignal)) {
      this.journal.finishAttempt(id, request, { admission: 'ACCEPTED', acceptedAt: null, errorCode: null, reconciled: true }, lease, this.now())
      return
    }
    if (!adapter.assertResearchAdmission) fail(422, 'NETWORK_PRIVATE_COMPARISON_REQUIRED')
    await networkWait(() => adapter.assertResearchAdmission!(actor.session, run.baseline, requestSignal), requestSignal)
    await this.validate(requestSignal)
    signal.throwIfAborted()
    if (this.now() >= run.admissionDeadline) return
    const pending = this.journal.beginAttempt(id, request, lease, this.now())
    try {
      const accepted = await networkWait(() => adapter.submit(pending.envelope, requestSignal), requestSignal)
      signal.throwIfAborted()
      this.journal.finishAttempt(id, pending, { admission: 'ACCEPTED', acceptedAt: accepted.acceptedAt, errorCode: null, lastResult: accepted.result }, lease, this.now())
    } catch (error) {
      if (signal.aborted) throw error // the committed UNKNOWN is the recovery point
      const code = safeNetworkCode(error)
      const admission = error instanceof SubmissionFailure && !error.retryable ? 'REJECTED' :
        error instanceof SubmissionFailure && ['PREDECESSOR_UNKNOWN', 'RATE_LIMITED', 'QUEUE_FULL'].includes(error.code) ? 'PENDING' : 'UNKNOWN'
      this.journal.finishAttempt(id, pending, { admission, acceptedAt: null, errorCode: code }, lease, this.now())
    }
  }
  private async work(id: string, actor: NetworkActor, lease: ComparisonLease, signal: AbortSignal) {
    const heartbeat = setInterval(() => {
      try { if (!this.journal.heartbeat(id, lease, this.now())) this.jobs.get(id)?.controller.abort() }
      catch { this.jobs.get(id)?.controller.abort() }
    }, 10000)
    heartbeat.unref()
    let nextObservation = 0, unknownCursor = -1
    try {
      let run = this.journal.read(id)
      if (terminal(run.view)) return
      const environment = this.environment(run.view.selection), adapter = this.adapter(environment)
      if (sha(environment) !== run.configDigest) fail(409, 'NETWORK_CONFIGURATION_CHANGED')
      await this.validate(signal)
      run.view.startedAt ??= new Date(this.now()).toISOString(); run.view.lifecycle = 'RUNNING'
      this.journal.save(run, lease, this.now())
      for (;;) {
        signal.throwIfAborted()
        if (!this.journal.heartbeat(id, lease, this.now())) fail(409, 'NETWORK_RUN_LEASE_LOST')
        run = this.journal.read(id)
        if (this.now() >= run.observationDeadline) break
        let attempted = 0, unavailable = false
        while (attempted < 32 && this.now() < run.admissionDeadline) {
          const request = this.journal.nextDue(id, this.now())
          if (!request) break
          try { await this.offer(id, request, actor, adapter, lease, signal) }
          catch (error) {
            if (signal.aborted || error instanceof NetworkBenchmarkError && fatal.has(error.code)) throw error
            const current = this.journal.read(id)
            current.view.errorCode = safeNetworkCode(error); current.view.completeness = 'UNRESOLVED'
            this.journal.save(current, lease, this.now()); unavailable = true; break
          }
          attempted++
          if (this.now() >= nextObservation) break
        }
        signal.throwIfAborted()
        run = this.journal.read(id)
        if (this.now() >= run.observationDeadline) break
        if (this.now() >= nextObservation) {
          const requestSignal = this.requestSignal(signal, run.observationDeadline)
          try {
            const unknown = this.journal.unknownPage(id, unknownCursor, 16)
            for (const request of unknown) {
              if (await networkWait(() => adapter.admission(request.eventId, requestSignal), requestSignal))
                this.journal.finishAttempt(id, request, { admission: 'ACCEPTED', acceptedAt: null, errorCode: null, reconciled: true }, lease, this.now())
              unknownCursor = request.ordinal
            }
            if (unknown.length < 16) unknownCursor = -1
            run = this.journal.read(id, true)
            const ids = this.journal.observationPage(id)
            const sample = await networkWait(() => adapter.observeIncremental(actor.session, run.baseline, ids, run.checkpoint, requestSignal), requestSignal)
            await this.validate(requestSignal)
            signal.throwIfAborted()
            this.journal.applySample(id, sample, ids, lease, this.now())
          } catch (error) {
            if (signal.aborted || error instanceof NetworkBenchmarkError && fatal.has(error.code)) throw error
            const current = this.journal.read(id)
            current.view.errorCode = this.now() >= current.observationDeadline ? 'NETWORK_OBSERVATION_TIMEOUT' : safeNetworkCode(error)
            current.view.completeness = 'UNRESOLVED'; current.scanCaughtUp = false
            this.journal.save(current, lease, this.now())
          }
          nextObservation = this.now() + environment.pollIntervalMs
        }
        run = this.journal.read(id)
        run.view.phase = this.now() >= run.admissionDeadline || this.journal.nextDueAt(id) === Infinity ? 'RECONCILING' : 'ADMITTING'
        this.journal.refresh(run, this.now()); this.journal.save(run, lease, this.now())
        const nextDue = unavailable || this.now() >= run.admissionDeadline ? Infinity : this.journal.nextDueAt(id)
        const wake = Math.min(nextObservation, nextDue, run.observationDeadline, this.now() + 10000)
        await this.wait(Math.max(1, wake - this.now()), signal)
      }
      run = this.journal.read(id)
      run.view.lifecycle = 'COMPLETED'; run.view.phase = 'FINISHED'; run.view.finishedAt = new Date(this.now()).toISOString()
      this.journal.finish(run, lease, this.now())
    } catch (error) {
      if (signal.aborted) return
      const run = this.journal.read(id)
      run.view.lifecycle = 'FAILED'; run.view.completeness = 'UNRESOLVED'; run.view.phase = 'FINISHED'
      run.view.finishedAt = new Date(this.now()).toISOString(); run.view.errorCode = safeNetworkCode(error)
      // Preserve partial receipts/failed attempts. A terminal arm can never be
      // resumed into a new observation or generation window.
      run.scanCaughtUp = false
      try { this.journal.finish(run, lease, this.now()) } catch { /* A newer owner retains its own evidence. */ }
    } finally { clearInterval(heartbeat) }
  }
  async close() {
    if (this.closing) return
    this.closing = true
    for (const controller of this.operations.keys()) controller.abort(new NetworkBenchmarkError(503, 'NETWORK_RUNNER_CLOSING'))
    for (const job of this.jobs.values()) job.controller.abort()
    await Promise.allSettled([...this.operations.values(), ...[...this.jobs.values()].map(job => job.done)])
    this.journalValue?.close(); this.journalValue = undefined
  }
}
