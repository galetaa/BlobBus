import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { researchReport } from '@blobbus/config/benchmark-research'
import { json } from './core-profile.js'
import { digest } from './plan.js'
import { experimentOptions, experimentVariant } from './experiments.js'
import { runExperiment } from './experiment-run.js'
import { readExperimentReport, verifyExperiment } from './verify-experiment.js'

export async function compareExperiments(referenceDir: string, variantDir: string) {
  const reference = researchReport.parse(readExperimentReport(referenceDir))
  const variant = researchReport.parse(readExperimentReport(variantDir))
  const a = reference.manifest, b = variant.manifest
  if (a.research.experiment.id !== 'reference' || b.research.experiment.id === 'reference')
    throw Error('EXPERIMENT_PAIR_REQUIRES_REFERENCE_AND_VARIANT')
  for (const key of ['scenario','seed','content','fee','horizonMs','runtimeSha256','lockfileSha256','node','designSha256','calibrationSha256'] as const)
    if (a[key] !== b[key]) throw Error('EXPERIMENT_PAIR_CONTEXT_MISMATCH ' + key)
  if (json(a.presets) !== json(b.presets) || a.research.catalogSha256 !== b.research.catalogSha256)
    throw Error('EXPERIMENT_PAIR_CONFIGURATIONS_MISMATCH')
  const adverse = b.research.experiment.adverse !== null
  if (!adverse && (reference.result.inputDigest !== variant.result.inputDigest || a.traceSha256 !== b.traceSha256
    || json(a.resources) !== json(b.resources))) throw Error('EXPERIMENT_PAIR_UNMATCHED_INPUT')
  const verifiedReference = await verifyExperiment(referenceDir)
  const verifiedVariant = await verifyExperiment(variantDir)
  const rows = reference.result.results.map((r, i) => {
    const v = variant.result.results[i]!
    const sameVerifiedSet = r.warmup.finalizedEventIdsSha256 === v.warmup.finalizedEventIdsSha256
      && r.steady.finalizedEventIdsSha256 === v.steady.finalizedEventIdsSha256
    const comparableGuarantee = r.readerGuarantee === v.readerGuarantee && v.readerGuarantee === 'MODELED_VERIFIED_READER'
    const settled = r.financialStatus === 'SETTLED' && v.financialStatus === 'SETTLED'
    const verifiedEvents = r.warmup.uniqueFinalized + r.steady.uniqueFinalized
    const costClaimAllowed = !adverse && comparableGuarantee && settled && sameVerifiedSet && verifiedEvents > 0
    return {
      preset: r.preset, referencePolicy: r.policy, variantPolicy: v.policy,
      affectedFactor: b.research.experiment.targetPresets.includes(r.preset) ? b.research.experiment.factor : null,
      comparison: { sameOfferedCohort: reference.result.inputDigest === variant.result.inputDigest,
        sameVerifiedSet, comparableGuarantee, settled, costClaimAllowed },
      reference: { warmup:r.warmup,steady:r.steady,finalizedWei:r.finalizedWei,provisionalWei:r.provisionalWei,upperReservedWei:r.upperReservedWei,faultsObserved:r.faultsObserved },
      variant: { warmup:v.warmup,steady:v.steady,finalizedWei:v.finalizedWei,provisionalWei:v.provisionalWei,upperReservedWei:v.upperReservedWei,faultsObserved:v.faultsObserved },
      deltaVariantMinusReference: {
        observedFinalizedWei: String(BigInt(v.finalizedWei) - BigInt(r.finalizedWei)),
        accepted: v.steady.accepted - r.steady.accepted,
        verifiedFinalized: v.steady.uniqueFinalized - r.steady.uniqueFinalized,
        applied: v.steady.applied - r.steady.applied,
        applicationCensored: v.steady.applicationCensored - r.steady.applicationCensored,
        dispatchUnknown: v.steady.deadlineUnknown - r.steady.deadlineUnknown,
      },
      finalizedCostRatio: costClaimAllowed && BigInt(r.finalizedWei) > 0n
        ? { numerator: v.finalizedWei, denominator: r.finalizedWei } : null,
    }
  })
  const report = {
    version:'bb1-experiment-pair-v1',source:'SIMULATED_EXOGENOUS',
    experiment:b.research.experiment.id,catalogSha256:b.research.catalogSha256,
    scenario:b.scenario,seed:b.seed,adverseScenarioComparison:adverse,
    referenceResultSha256:verifiedReference.resultSha256,variantResultSha256:verifiedVariant.resultSha256,
    independentLedgerAndReplay:true,rows,
    statisticalClaim:'NONE_SINGLE_PAIR',
    limitation:'Observed finalized-cost deltas exclude unresolved future debits and are not a savings claim. A cost ratio is emitted only for settled, equal verified cohorts with equal reader guarantees. Adverse inputs are explicitly separate scenario comparisons.',
  }
  return {...report,comparisonSha256:digest(json(report))}
}
export async function runExperimentPair(args:string[]) {
  const [scenario,seed,content,fee,preset,experiment,directory,...extra]=args
  if(!directory||!experiment||experimentVariant(experiment).factor==='reference')throw Error('Usage: experiment run-pair SCENARIO SEED CONTENT FEE PRESET EXPERIMENT OUTPUT_DIR [--budget-wei WEI]')
  const options=experimentOptions(extra)
  if(options.experiment!=='reference')throw Error('DUPLICATE_PAIR_EXPERIMENT')
  const dir=resolve(directory)
  mkdirSync(dir,{mode:0o700})
  const input=[scenario!,seed!,content!,fee!,preset!]
  const budget=options.budgetLimitWei===undefined?[]:['--budget-wei',options.budgetLimitWei]
  try{
    await runExperiment([...input,join(dir,'reference'),'--experiment','reference',...budget])
    await runExperiment([...input,join(dir,'variant'),'--experiment',experiment,...budget])
    const comparison=await compareExperiments(join(dir,'reference'),join(dir,'variant'))
    writeFileSync(join(dir,'comparison.json'),json(comparison)+'\n',{flag:'wx',mode:0o600,flush:true})
    return {directory:dir,...comparison}
  }catch(error){
    writeFileSync(join(dir,'pair-failure.json'),json({status:'FAILED',source:'SIMULATED_EXOGENOUS',version:'bb1-experiment-pair-v1'})+'\n',{flag:'wx',mode:0o600,flush:true})
    throw error
  }
}
