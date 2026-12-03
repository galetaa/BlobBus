import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { loadApplicationManifest, verifyEnvelope } from '@blobbus/config'
import { cohort } from './cohort.js'
import { Journal } from './core-journal.js'
import { json } from './core-profile.js'
import { stopPending, decideTerminal, syncDirectory, type StopBoundary } from './core-stop.js'
import { workerIdentity } from './core-worker.js'
import { digest } from './plan.js'
import { failureTimeline } from './faults.js'
import { experimentOptions, experimentPolicy, experimentProfile, type ExperimentProfile } from './experiments.js'
import { ResearchReplay } from './research-replay.js'

import { GroupCheckpoint, PausedCheckpoint, publishJson as publish, applicationFromHeader, type CohortHeader } from './group-checkpoint.js'

function source(profile: ExperimentProfile, controls: NonNullable<Parameters<typeof cohort>[5]> = {}) {
  return cohort(profile.row, profile.seed, profile.content, profile.plan.version,
    profile.plan.timeline.warmup + profile.plan.timeline.steady, {
      scenarioId: profile.selected.scenarioId,
      ...(profile.selected.adversarial && { adversarial: profile.selected.adversarial }),
      ...controls,
    })
}
export async function previewExperiment(profile: ExperimentProfile) {
  const input = new Journal('cohort.jsonl.gz')
  let requests = 0, warmup = 0, steady = 0, inputDigest = ''
  const unique = new Set<string>(), injections: Record<string, number> = {}
  for await (const entry of source(profile)) {
    input.row(entry)
    if (entry.kind === 'offered') {
      requests++
      if (entry.offeredAtMs < profile.plan.timeline.warmup) warmup++; else steady++
      unique.add((entry.envelope as { expectedEventId: string }).expectedEventId)
      if ('injection' in entry) injections[entry.injection] = (injections[entry.injection] ?? 0) + 1
    }
    if (entry.kind === 'complete') inputDigest = entry.offeredRowsSha256
  }
  const file = input.finish()
  const result = {
    version: 'bb1-research-preview-v1', environment: 'LOCAL_SIMULATION', source: profile.model.series,
    manifest: profile.manifest, manifestSha256: digest(json(profile.manifest) + '\n'),
    workload: { offered: requests, uniqueEventIds: unique.size, warmupRequests: warmup, steadyRequests: steady,
      offeredRowsSha256: inputDigest, cohortGzipSha256: file.sha256, cohortGzipBytes: input.byteLength, injections },
    failureTimeline: failureTimeline(profile.failure),
    policies: profile.configurations.map((c) => ({ preset: c.preset, policy: experimentPolicy(profile.variant, c.preset) })),
    qualification: 'Simulation only. Fault outcomes are produced by execution, not inferred from this timeline.',
    budgetFeasibility: 'EVALUATED_PER_DECISION',
  }
  return { ...result, previewSha256: digest(json(result)) }
}
export async function runExperiment(args: string[], replayStop?: StopBoundary, managedControl?: string, maxOutputBytes?: number, campaignControl?: string) {
  if (!args[5]) throw Error('MISSING_OUTPUT_DIRECTORY')
  const options = experimentOptions(args.slice(6)), profile = await experimentProfile(args.slice(0, 5), options)
  const dir = resolve(args[5])
  const group = campaignControl ? new GroupCheckpoint(dir, campaignControl, profile.manifest, args) : undefined
  if (group) group.openDirectory()
  else { mkdirSync(dir, { mode: 0o700 }); syncDirectory(dirname(dir)) }
  const files: Journal[] = [], engines = new Map<string, ResearchReplay>()
  let header = group?.saved?.header
  let requests = group?.saved?.offered ?? 0, lastAt = group?.saved?.lastAt ?? 0,
    inputDigest = group?.saved?.inputDigest ?? '', stop: StopBoundary | undefined
  const start = performance.now(), startedAt = new Date().toISOString()
  let lastProgress = -Infinity, lastPhase = ''
  function progress(phase: string, atMs: number) {
    if (phase === lastPhase && performance.now() - lastProgress < 1000) return
    lastProgress = performance.now(); lastPhase = phase
    const sample = { startedAt, sampledAt: new Date().toISOString(),
      elapsedMs: Math.floor(performance.now() - start), phase, modelTimeMs: atMs,
      offered: requests, plannedOffers: null, policies: [...engines].map(([journal, e]) => ({ journal, ...e.progress() })) }
    group?.recordProgress(sample)
    publish(dir, 'progress.json', sample)
  }
  function shouldStop(phase: StopBoundary['phase'], atMs: number) {
    if (stop) return true
    if (maxOutputBytes !== undefined && files.reduce((n, f) => n + f.byteLength, 0) >= maxOutputBytes)
      throw Error('RESEARCH_OUTPUT_LIMIT')
    const requested = replayStop ? replayStop.phase === phase && replayStop.offered === requests && replayStop.atMs === atMs
      : stopPending(dir) || (!!managedControl && stopPending(managedControl))
    if (requested) {
      decideTerminal(dir, 'STOP'); stop = { phase, atMs, offered: requests }
      publish(dir, 'stop.json', stop)
      for (const engine of engines.values()) engine.stop(atMs)
      progress('RECONCILING', atMs)
    }
    return requested
  }
  try {
    publish(dir, 'worker.json', workerIdentity())
    if (!group?.saved) publish(dir, 'manifest.json', profile.manifest)
    const names = ['cohort', ...profile.configurations.map(c => c.journal)]
    if (group) await group.openJournals(names, files)
    else for (const name of names) files.push(new Journal(name + '.jsonl.gz', dir))
    const input = files[0]!
    let application: ReturnType<typeof loadApplicationManifest> | undefined
    function initialize(entry: CohortHeader) {
      application = applicationFromHeader(entry)
      const grants = entry.application.allowedProducerEpochs.map((g) => g.producer)
      for (const [i, config] of profile.configurations.entries()) {
        const out = files[i + 1]!, policy = experimentPolicy(profile.variant, config.preset)
        if (!group?.saved) out.row({ kind: 'RESEARCH_POLICY', preset: config.preset, policy, experimentSha256: profile.manifest.research.experimentSha256 })
        engines.set(config.journal, new ResearchReplay(profile.plan, profile.model, profile.trace,
          config.preset, grants, profile.row.producerWeights ?? [1], profile.fixed,
          (kind, item) => out.row({ kind, ...item }), policy, profile.failure))
      }
    }
    if (header) { initialize(header); await group!.restore(engines, header) }
    const resume = group?.resumeCursor()
    if (!inputDigest) for await (const entry of source(profile, {
      stopGeneration: () => shouldStop('GENERATING', lastAt),
      ...(resume && { resume }),
      ...(group && { pause: { requested: () => group.due(),
        save: cursor => group.save({ header: header!, offered: requests, lastAt, inputDigest, cursor }, files, engines),
      } }),
    })) {
      input.row(entry)
      if (entry.kind === 'manifest') {
        header = entry
        initialize(entry)
        progress('GENERATING', 0)
      } else if (entry.kind === 'offered') {
        if (!application) throw Error('MISSING_RESEARCH_MANIFEST')
        const checked = await verifyEnvelope(entry.envelope, application)
        requests++; lastAt = entry.offeredAtMs
        for (const engine of engines.values()) engine.request(checked, lastAt,
          (entry.envelope as { expectedEventId: string }).expectedEventId)
        progress('GENERATING', lastAt)
        if (requests % 64 === 0) await setImmediate()
      } else if (entry.kind === 'complete' || entry.kind === 'stopped') {
        if (requests !== entry.offered) throw Error('RESEARCH_REQUEST_COUNT_MISMATCH')
        inputDigest = entry.offeredRowsSha256
      }
    }
    if (!inputDigest || engines.size !== profile.configurations.length) throw Error('INCOMPLETE_RESEARCH_INPUT')
    for (let at = group?.saved?.drainAt ?? lastAt; at < profile.plan.censorAtMs; at += profile.plan.fees.slotMs) {
      if (group?.due() && !stop) group.save({ header: header!, offered: requests, lastAt, inputDigest, drainAt: at }, files, engines)
      shouldStop('DRAINING', at)
      const end = Math.min(at + profile.plan.fees.slotMs - 1, profile.plan.censorAtMs - 1)
      for (const engine of engines.values()) engine.advance(end)
      progress(stop ? 'RECONCILING' : 'DRAINING', end)
    }
    if (replayStop && !stop && !shouldStop('DRAINING', profile.plan.censorAtMs)) throw Error('UNREACHABLE_RESEARCH_STOP')
    if (!stop && (decideTerminal(managedControl ?? dir, 'FINISH') || (managedControl && decideTerminal(dir, 'FINISH'))))
      shouldStop('DRAINING', profile.plan.censorAtMs)
    const results = profile.configurations.map((config) => ({ preset: config.preset,
      policy: experimentPolicy(profile.variant, config.preset), ...engines.get(config.journal)!.finish() }))
    if (results.some((r) => r.requests !== requests || r.warmup.offered + r.steady.offered !== r.uniqueOffered)) throw Error('RESEARCH_COVERAGE_MISMATCH')
    progress('WRITING', profile.plan.censorAtMs)
    const result = { version: 'bb1-research-result-v1', status: stop ? 'STOPPED' : 'COMPLETED', ...(stop && { stop }),
      source: 'SIMULATED_EXOGENOUS', evidenceClass: 'LOCAL_SIMULATION',
      manifestSha256: digest(readFileSync(join(dir, 'manifest.json'))),
      experimentSha256: profile.manifest.research.experimentSha256,
      inputDigest, offered: requests, files: files.map((j) => j.finish()), results }
    publish(dir, 'result.json', result)
    group?.retire()
    return { directory: dir, ...result, resultSha256: digest(readFileSync(join(dir, 'result.json'))) }
  } catch (error) {
    if (error instanceof PausedCheckpoint || group?.recoverable()) {
      for (const j of files) j.suspend()
      throw error
    }
    for (const j of files) j.close()
    publish(dir, 'failure.json', { version: 'bb1-research-failure-v1', status: 'FAILED' })
    throw error
  } finally { group?.close() }
}
