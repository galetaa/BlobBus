import { registryBatch } from '@blobbus/chain'
import type { VerifiedRecord } from '@blobbus/protocol'
import { priceTransports } from '@blobbus/scheduler/cost'
import { cohort } from './cohort.js'
import { Journal } from './core-journal.js'
import { ModeledSender, modeledGas } from './core-model.js'
import { coreProfile, json } from './core-profile.js'
import { digest } from './plan.js'
import { requiredTransport } from './baselines.js'

export function coreOptions(args: string[], allowReview: boolean) {
  let budgetLimitWei: string | undefined
  let review: string | undefined
  let selectionFile: string | undefined
  let selectionSha256: string | undefined
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i],
      value = args[i + 1]
    if (!value) throw Error('MISSING_CORE_OPTION_VALUE')
    if (option === '--budget-wei' && budgetLimitWei === undefined)
      budgetLimitWei = value
    else if (option === '--selection-file' && selectionFile === undefined)
      selectionFile = value
    else if (option === '--selection-sha256' && selectionSha256 === undefined && /^[a-f0-9]{64}$/.test(value))
      selectionSha256 = value
    else if (
      allowReview &&
      option === '--review-sha256' &&
      review === undefined &&
      /^[a-f0-9]{64}$/.test(value)
    )
      review = value
    else throw Error('INVALID_CORE_OPTION')
  }
  if (!!selectionFile !== !!selectionSha256) throw Error('MISSING_SELECTION_PIN_OR_FILE')
  return { budgetLimitWei, review,
    selectionSource: selectionFile && selectionSha256
      ? { file: selectionFile, sha256: selectionSha256 } : undefined }
}

type Profile = Awaited<ReturnType<typeof coreProfile>>
function firstQuote(profile: Profile, record: VerifiedRecord, at: number) {
  const { plan, model, trace, fixed } = profile
  // At first admission, use the latest observable header, or wait for genesis.
  const header =
    trace
      .filter((h) => h.observedAtMs <= at + model.admissionCommitDelayMs)
      .at(-1) ?? trace[0]!
  const sender = new ModeledSender(plan, model)
  const batch = registryBatch(record.context, [record])
  const gas = modeledGas(batch, fixed, model.gasMarginBps)
  const quote = sender.quote(header)
  const { calldata, blob } = priceTransports(
    quote,
    sender.funds,
    gas.CALLDATA,
    gas.BLOB,
  )
  return {
    eventId: record.eventId,
    batchBytes: batch.byteLength,
    header: header.blockHash,
    observedAtMs: header.observedAtMs,
    networkGasCap: quote.networkGasCap,
    calldata: { ...calldata, ...gas.CALLDATA },
    blob: { ...blob, ...gas.BLOB },
  }
}

// Derive the exact offered input and the first singleton quote without running a
// scheduler, collecting research outcomes, or persisting signed material.
export async function previewCore(profile: Profile) {
  const { plan, row, seed, content, manifest, model } = profile
  let probe: ReturnType<typeof firstQuote> | undefined
  const journal = new Journal('cohort.jsonl.gz')
  let warmup = 0,
    steady = 0,
    payloadBytes = 0,
    offeredRowsSha256 = ''
  const offerHorizon = plan.timeline.warmup + plan.timeline.steady
  for await (const entry of cohort(
    row,
    seed,
    content,
    plan.version,
    offerHorizon,
    {
      onVerifiedOffer(record, at) {
        probe ??= firstQuote(profile, record, at)
        payloadBytes += (record.record.payload.length - 2) / 2
        if (at < plan.timeline.warmup) warmup++
        else steady++
      },
    },
  )) {
    journal.row(entry)
    if (entry.kind === 'complete') {
      if (entry.offered !== warmup + steady) throw Error('OFFER_COUNT_MISMATCH')
      offeredRowsSha256 = entry.offeredRowsSha256
    }
  }
  const journalHash = journal.finish().sha256
  if (!offeredRowsSha256) throw Error('INCOMPLETE_SIMULATION_INPUT')
  const initialQuote = probe
  const policies = manifest.presets.map((preset) => {
    const required = requiredTransport(preset)
    const feasible =
      !!initialQuote &&
      (required === 'CALLDATA'
        ? initialQuote.calldata.feasible
        : required === 'BLOB'
          ? initialQuote.blob.feasible
          : initialQuote.calldata.feasible || initialQuote.blob.feasible)
    return {
      preset,
      requiredTransport: required ?? 'AUTO',
      initialQuoteFeasible: feasible,
    }
  })
  const manifestBytes = Buffer.from(json(manifest) + '\n')
  const report = {
    version: 'bb1-core-dry-run-v1',
    environment: 'LOCAL_SIMULATION',
    fork: model.fork,
    protocolVersion: 1,
    codecVersion: 1,
    manifest,
    manifestSha256: digest(manifestBytes),
    workload: {
      profile: row,
      version: plan.version,
      timelineMs: plan.timeline,
      offered: warmup + steady,
      warmup,
      steady,
      payloadBytes,
      offeredRowsSha256,
      cohortGzipSha256: journalHash,
      cohortGzipBytes: journal.byteLength,
    },
    minimumOutputBytes: journal.byteLength + manifestBytes.length,
    firstSingletonQuote: initialQuote ?? null,
    policies,
    startAllowed: policies.every((p) => p.initialQuoteFeasible),
  }
  return { ...report, reviewSha256: digest(json(report)) }
}
