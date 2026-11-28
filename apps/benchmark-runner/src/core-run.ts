import { Journal } from './core-journal.js'
import {
  mkdirSync,
  readFileSync,
  statfsSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { coreProfile, json } from './core-profile.js'
import { coreOptions, previewCore } from './core-preview.js'
export { json } from './core-profile.js'
import { cohort } from './cohort.js'
import { CoreReplay } from './core-replay.js'
import { digest } from './plan.js'

function publish(dir: string, file: string, body: unknown) {
  const temp = join(dir, file + '.tmp')
  writeFileSync(temp, json(body) + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
  renameSync(temp, join(dir, file))
}
export async function runCore(args: string[]) {
  if (!args[5]) throw Error('MISSING_OUTPUT_DIRECTORY')
  const options = coreOptions(args.slice(6), true)
  const profile = await coreProfile(args.slice(0, 5), options.budgetLimitWei)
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
  mkdirSync(dir, { mode: 0o700 })
  const files: Journal[] = []
  try {
    publish(dir, 'manifest.json', manifest)
    if (reviewed) publish(dir, 'dry-run.json', reviewed)
    const journal = (name: string) => {
      const j = new Journal(name + '.jsonl.gz', dir)
      files.push(j)
      return j
    }
    const input = journal('cohort')
    const engines = new Map<string, CoreReplay>()
    let inputDigest = '',
      offered = 0
    for await (const entry of cohort(
      row,
      seed,
      content,
      plan.version,
      plan.timeline.warmup + plan.timeline.steady,
      {
        onVerifiedOffer(e, t) {
          for (const engine of engines.values()) engine.offer(e, t)
        },
      },
    )) {
      input.row(entry)
      if (entry.kind === 'manifest') {
        const producers = entry.application.allowedProducerEpochs.map(
          (g) => g.producer,
        )
        for (const config of configurations) {
          const target = journal(config.journal)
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
      if (entry.kind === 'complete') {
        inputDigest = entry.offeredRowsSha256
        offered = entry.offered
      }
    }
    if (!inputDigest || engines.size !== configurations.length)
      throw Error('INCOMPLETE_SIMULATION_INPUT')
    if (reviewed && reviewed.workload.offeredRowsSha256 !== inputDigest)
      throw Error('REVIEWED_WORKLOAD_CHANGED')
    const results = configurations.map((config) => ({
      preset: config.preset,
      ...(grid && { configuration: config }),
      ...engines.get(config.journal)!.finish(),
    }))
    for (const r of results)
      if (r.warmup.offered + r.steady.offered !== offered)
        throw Error('OFFER_COUNT_MISMATCH')
    const result = {
      status: 'COMPLETED',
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
        result.files[0]?.sha256 !== reviewed.workload.cohortGzipSha256 ||
        input.byteLength !== reviewed.workload.cohortGzipBytes)
    )
      throw Error('REVIEWED_WORKLOAD_CHANGED')
    publish(dir, 'result.json', result)
    return {
      directory: dir,
      resultSha256: digest(readFileSync(join(dir, 'result.json'))),
      offered,
      results,
    }
  } catch (e) {
    for (const f of files) f.close()
    publish(dir, 'failure.json', { status: 'FAILED' })
    throw e
  }
}
