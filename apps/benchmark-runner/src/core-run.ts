import {
  stopPending,
  decideTerminal,
  syncDirectory,
  type StopBoundary,
} from './core-stop.js'
import { workerIdentity } from './core-worker.js'
import { Journal } from './core-journal.js'
import {
  mkdirSync,
  readFileSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { coreProfile, json } from './core-profile.js'
import { coreOptions, previewCore } from './core-preview.js'
export { json } from './core-profile.js'
import { cohort } from './cohort.js'
import { CoreReplay } from './core-replay.js'
import { digest } from './plan.js'

import { GroupCheckpoint, PausedCheckpoint, publishJson as publish, type CohortHeader } from './group-checkpoint.js'

export async function runCore(
  args: string[],
  replayStop?: StopBoundary,
  managedControl?: string,
  campaignControl?: string,
) {
  if (!args[5]) throw Error('MISSING_OUTPUT_DIRECTORY')
  const options = coreOptions(args.slice(6), true)
  const profile = await coreProfile(args.slice(0, 5), options.budgetLimitWei, options.selectionSource)
  const {
    plan,
    model,
    row,
    seed,
    content,
    trace,
    fixed,
    configurations,
    manifest,
    grid,
    selection,
  } = profile
  const dir = resolve(args[5])
  let reviewed: Awaited<ReturnType<typeof previewCore>> | undefined
  if (options.review) {
    reviewed = await previewCore(profile)
    if (reviewed.reviewSha256 !== options.review) throw Error('STALE_DRY_RUN')
    if (!reviewed.startAllowed) throw Error('DRY_RUN_INFEASIBLE')
    const space = statfsSync(dirname(dir), { bigint: true })
    if (space.bavail * space.bsize < BigInt(reviewed.minimumOutputBytes))
      throw Error('INSUFFICIENT_STORAGE')
  }
  const group = campaignControl ? new GroupCheckpoint(dir, campaignControl, manifest, args) : undefined
  if (group) group.openDirectory()
  else { mkdirSync(dir, { mode: 0o700 }); syncDirectory(dirname(dir)) }
  const files: Journal[] = []
  try {
    publish(dir, 'worker.json', workerIdentity())
    if (!group?.saved) publish(dir, 'manifest.json', manifest)
    if (selection && !group?.saved) {
      writeFileSync(join(dir, 'training-selection.json'), selection.bytes, { flag: 'wx', mode: 0o600, flush: true })
      syncDirectory(dir)
    }
    if (reviewed) publish(dir, 'dry-run.json', reviewed)
    const names = ['cohort', ...configurations.map(c => c.journal)]
    if (group) await group.openJournals(names, files)
    else for (const name of names) files.push(new Journal(name + '.jsonl.gz', dir))
    const input = files[0]!
    const engines = new Map<string, CoreReplay>()
    let header = group?.saved?.header
    let inputDigest = group?.saved?.inputDigest ?? '',
      offered = group?.saved?.offered ?? 0,
      lastOfferAt = group?.saved?.lastAt ?? 0
    const start = performance.now()
    const startedAt = new Date().toISOString()
    let lastSample = -Infinity
    let phase: string | undefined
    function progress(
      next: 'GENERATING' | 'DRAINING' | 'RECONCILING' | 'WRITING',
      atMs: number,
    ) {
      const now = performance.now()
      if (phase === next && now - lastSample < 1000) return
      phase = next
      lastSample = now
      const sample = {
        startedAt,
        sampledAt: new Date().toISOString(),
        elapsedMs: Math.floor(now - start),
        phase,
        modelTimeMs: atMs,
        offered,
        plannedOffers: reviewed?.workload.offered ?? null,
        policies: [...engines].map(([journal, engine]) => ({
          journal,
          ...engine.progress(),
        })),
      }
      group?.recordProgress(sample)
      publish(dir, 'progress.json', sample)
    }
    let stop: StopBoundary | undefined
    function shouldStop(phase: StopBoundary['phase'], atMs: number) {
      if (stop) return true
      const requested = replayStop
        ? replayStop.phase === phase &&
          replayStop.offered === offered &&
          replayStop.atMs === atMs
        : stopPending(dir) || (!!managedControl && stopPending(managedControl))
      if (requested) {
        if ((replayStop || managedControl) && !decideTerminal(dir, 'STOP'))
          throw Error('RUN_ALREADY_FINISHING')
        stop = { phase, atMs, offered }
        // Keep the exact observed cut even if reconciliation later fails.
        publish(dir, 'stop.json', stop)
        for (const engine of engines.values()) engine.stop(atMs)
        progress('RECONCILING', atMs)
      }
      return requested
    }
    function initialize(entry: CohortHeader) {
      const producers = entry.application.allowedProducerEpochs.map(
        (g) => g.producer,
      )
      for (const [i, config] of configurations.entries()) {
        const target = files[i + 1]!
        engines.set(
          config.journal,
          new CoreReplay(
            plan,
            model,
            trace,
            config.preset,
            producers,
            row.producerWeights ?? [1],
            fixed,
            (kind, item) => target.row({ kind, ...item }),
            {
              ...(config.timeoutMs !== null && {
                timeoutMs: config.timeoutMs,
              }),
              ...(config.fillBasisPoints !== null && {
                fillBasisPoints: config.fillBasisPoints,
              }),
            },
          ),
        )
      }
    }
    if (header) { initialize(header); await group!.restore(engines, header) }
    const resume = group?.resumeCursor()
    if (!inputDigest) for await (const entry of cohort(
      row,
      seed,
      content,
      plan.version,
      plan.timeline.warmup + plan.timeline.steady,
      {
        ...(resume && { resume }),
        ...(group && { pause: {
          requested: () => group.due(),
          save: cursor => group.save({ header: header!, offered, lastAt: lastOfferAt, inputDigest, cursor }, files, engines),
        } }),
        stopGeneration: () => shouldStop('GENERATING', lastOfferAt),
        onVerifiedOffer(e, t) {
          offered++
          lastOfferAt = t
          for (const engine of engines.values()) engine.offer(e, t)
          progress('GENERATING', t)
        },
      },
    )) {
      input.row(entry)
      if (entry.kind === 'manifest') {
        header = entry
        initialize(entry)
        progress('GENERATING', 0)
      }
      if (entry.kind === 'complete' || entry.kind === 'stopped') {
        inputDigest = entry.offeredRowsSha256
        if (offered !== entry.offered) throw Error('OFFER_COUNT_MISMATCH')
      }
    }
    if (!inputDigest || engines.size !== configurations.length)
      throw Error('INCOMPLETE_SIMULATION_INPUT')
    const truncated = stop?.phase === 'GENERATING'
    if (
      reviewed &&
      !truncated &&
      reviewed.workload.offeredRowsSha256 !== inputDigest
    )
      throw Error('REVIEWED_WORKLOAD_CHANGED')
    // During drain, each boundary precedes all work at that timestamp. Keep
    // all policies on the same clock so that a stop can be replayed exactly.
    for (let at = group?.saved?.drainAt ?? lastOfferAt; at < plan.censorAtMs; at += plan.fees.slotMs) {
      if (group?.due() && !stop) group.save({ header: header!, offered, lastAt: lastOfferAt, inputDigest, drainAt: at }, files, engines)
      shouldStop('DRAINING', at)
      const end = Math.min(at + plan.fees.slotMs - 1, plan.censorAtMs - 1)
      for (const engine of engines.values()) engine.advance(end)
      progress(stop ? 'RECONCILING' : 'DRAINING', end)
    }
    if (!stop) {
      const end = plan.censorAtMs
      if (replayStop) {
        if (!shouldStop('DRAINING', end))
          throw Error('UNREACHABLE_STOP_BOUNDARY')
      } else if (
        decideTerminal(managedControl ?? dir, 'FINISH') ||
        (managedControl && decideTerminal(dir, 'FINISH'))
      )
        shouldStop('DRAINING', end)
    }
    const results = configurations.map((config) => ({
      preset: config.preset,
      ...((grid || selection) && { configuration: config }),
      ...engines.get(config.journal)!.finish(),
    }))
    progress('WRITING', plan.censorAtMs)
    for (const r of results)
      if (r.warmup.offered + r.steady.offered !== offered)
        throw Error('OFFER_COUNT_MISMATCH')
    const result = {
      status: stop ? 'STOPPED' : 'COMPLETED',
      ...(stop && { stop }),
      ...(reviewed && { reviewSha256: reviewed.reviewSha256 }),
      source: model.series,
      manifestSha256: digest(readFileSync(join(dir, 'manifest.json'))),
      inputDigest,
      offered,
      files: files.map((x) => x.finish()),
      results,
    }
    if (
      reviewed &&
      (result.manifestSha256 !== reviewed.manifestSha256 ||
        (!truncated &&
          (result.files[0]?.sha256 !== reviewed.workload.cohortGzipSha256 ||
            input.byteLength !== reviewed.workload.cohortGzipBytes)))
    )
      throw Error('REVIEWED_WORKLOAD_CHANGED')
    publish(dir, 'result.json', result)
    group?.retire()
    return {
      directory: dir,
      status: result.status,
      ...(stop && { stop }),
      resultSha256: digest(readFileSync(join(dir, 'result.json'))),
      offered,
      results,
    }
  } catch (e) {
    if (e instanceof PausedCheckpoint || group?.recoverable()) {
      for (const f of files) f.suspend()
      throw e
    }
    for (const f of files) f.close()
    publish(dir, 'failure.json', { status: 'FAILED' })
    throw e
  } finally { group?.close() }
}
