import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import { mkdtemp, rm, readFile, appendFile, writeFile } from 'node:fs/promises'
import { gzipSync, gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cohort } from '../dist/cohort.js'
import { study } from '../dist/plan.js'
import { coreModel } from '../dist/core-model.js'
import { loadApplicationManifest, verifyEnvelope } from '@blobbus/config'
import { coldPredictor, observeBin, observeHead } from '@blobbus/scheduler'
import { bytes32, address } from '@blobbus/protocol'
import { experimentCatalog, experimentMatrix, experimentProfile, experimentVariant, referencePolicy } from '../dist/experiments.js'
import { ResearchReplay } from '../dist/research-replay.js'
import { ResearchSender } from '../dist/research-sender.js'
import { selectResearch } from '../dist/research-selection.js'
import { failureClock } from '../dist/faults.js'
import { initialScore } from '../dist/amfs.js'
import { runExperiment, previewExperiment } from '../dist/experiment-run.js'
import { verifyCore } from '../dist/verify-core.js'
import { auditResearchLedger } from '../dist/verify-experiment.js'
import { runExperimentPair } from '../dist/experiment-pair.js'

async function fixture(scenario, horizon = 260000) {
  const plan = study(), selected = plan.offeredScenario(scenario), rows = [], grants = []
  let application
  for await (const entry of cohort(selected.row, 1, 'pseudorandom', plan.version, horizon, selected)) {
    if (entry.kind === 'manifest') {
      grants.push(...entry.application.allowedProducerEpochs.map(g => g.producer))
      application = loadApplicationManifest(Buffer.from(JSON.stringify(entry.application) + '\n'), entry.manifestSha256,
        new Map([[entry.application.schemas[0].file, Buffer.from(entry.schemaFileUtf8)]]))
    } else if (entry.kind === 'offered') rows.push({ ...entry, checked: await verifyEnvelope(entry.envelope, application) })
  }
  return { plan, selected, rows, grants, application }
}
function replay(f, preset, policy = referencePolicy, failure = { id: 'healthy', base: f.selected.row.id, faults: [] }, overrides = {}) {
  const records = []
  const engine = new ResearchReplay({ ...f.plan, censorAtMs: 500000, ...overrides }, { ...coreModel(), finalityLagBlocks: 2 },
    f.plan.trace('medium'), preset, f.grants, f.selected.row.producerWeights ?? [1], 3982n,
    (kind, row) => records.push({ kind, ...row }), policy, failure)
  for (const row of f.rows) engine.request(row.checked, row.offeredAtMs, row.envelope.expectedEventId)
  const result = engine.finish()
  return { engine, records, result }
}

test('the versioned catalog implements every frozen ablation and adverse input, with explicit controls and stable matrix hash', async () => {
  const plan = study(), catalog = experimentCatalog()
  assert.equal(catalog.variants.length, 24)
  assert.equal(new Set(catalog.variants.map(v => v.id)).size, 24)
  for (const [factor, values] of Object.entries(plan.ablations)) {
    assert.deepEqual(catalog.variants.filter(v => v.factor === factor).map(v => v.value), values)
    for (const variant of catalog.variants.filter(v => v.factor === factor)) {
      const differences = Object.keys(referencePolicy).filter(k => variant.policy[k] !== referencePolicy[k])
      assert.deepEqual(differences, variant.equalsReference ? [] : [factor])
    }
  }
  assert.deepEqual(catalog.variants.filter(v => v.adverse).map(v => v.adverse), plan.adverse)
  const matrix = experimentMatrix('smoke')
  assert.equal(matrix.matrixSha256, experimentMatrix('smoke').matrixSha256)
  assert.equal(matrix.rows.filter(v => v.series === 'fault').length, 3)
  for (const variant of catalog.variants.slice(1)) {
    assert(matrix.rows.some(v => v.experiment === variant.id))
    assert(matrix.rows.some(v => v.experiment === 'reference' && v.pair === variant.id))
  }
  assert.throws(() => experimentVariant('made-up'), /UNKNOWN_EXPERIMENT/)
  await assert.rejects(experimentProfile(['W7-outages','1','zero80','medium','paired']), /INVALID_FAULT_PROFILE/)
  await assert.rejects(experimentProfile(['W1-01','1','pseudorandom','medium','blobbus_v1'], {experiment:'b6PrefixBytes-8192'}), /TARGET_NOT_SELECTED/)
})

test('W6 actually rejects signature faults, returns duplicates idempotently, recovers gaps and blocks authentic conflicting lanes for all B0-B7', async () => {
  const f = await fixture('W6-duplicates-10')
  const released = f.rows.find(r => r.injection === 'RELEASE_WITHHELD')
  const child = f.rows.find(r => r.envelope.previousEventId === released.envelope.expectedEventId)
  assert(child.offeredAtMs < released.offeredAtMs)
  for (const preset of f.plan.presets) {
    const { engine, result, records } = replay(f, preset)
    assert(result.refusals.INVALID_SIGNATURE > 0, preset)
    assert(result.refusals.PREDECESSOR_UNKNOWN > 0, preset)
    assert(result.refusals.SEQUENCE_CONFLICT > 0, preset)
    assert(result.duplicateResponses > 0, preset)
    assert.equal(result.blockedLanes, 1, preset)
    const acceptedRelease = engine.queue.events.get(released.envelope.expectedEventId)
    const acceptedChild = engine.queue.events.get(child.envelope.expectedEventId)
    assert(acceptedRelease.accepted !== null && acceptedChild.accepted >= acceptedRelease.accepted)
    assert(acceptedChild.retries > 0)
    for (const invalid of f.rows.filter(r => r.injection === 'INVALID_SIGNATURE'))
      assert(!engine.queue.events.has(invalid.envelope.expectedEventId))
    const prepared = records.filter(r => r.kind === 'PREPARED').flatMap(r => r.eventIds)
    assert.equal(new Set(prepared).size, prepared.length)
    const applied = records.filter(r => r.kind === 'APPLIED').flatMap(r => r.eventIds)
    assert.equal(new Set(applied).size, applied.length)
    assert.equal(result.warmup.applied + result.warmup.applicationCensored, result.warmup.offered)
    assert.equal(result.steady.applied + result.steady.applicationCensored, result.steady.offered)
    assert(result.finalizedWei > 0n)
  }
})

test('RPC outages prevent execution, lost replies retain UNKNOWN without fabricated response timestamps, and reorgs reverse provisional costs', () => {
  const plan = study(), model = { ...coreModel(), finalityLagBlocks: 3 }, records = [], callbacks = []
  const sender = new ResearchSender(plan, model, (kind, row) => records.push({kind,...row}), {
    accepted: (tx, at) => callbacks.push({kind:'response',at,nonce:tx.nonce}),
    included: () => {}, finalized: () => {}, orphaned: () => {},
  })
  const failure = {id:'test',base:'W1-1',faults:[
    {kind:'rpc-unavailable',atMs:0,durationMs:20000},
    {kind:'lost-response',atMs:20000,durationMs:15000},
  ]}
  const clock = failureClock(failure), headers = plan.trace('medium').map(h=>({...h,gasUsed:'0',blobGasUsed:'0'}))
  const tx = sender.prepare({prepared:0,batchHash:'batch',transport:'BLOB',eventIds:['e'],upper:10n**18n,gas:27000n,gasLimit:32400n,tip:100n})
  let nextHead = 0
  for (let at = 0; at <= 24120; at++) {
    if (at === sender.nextRpcAt) sender.rpc(at,clock(at))
    if (headers[nextHead]?.observedAtMs === at) sender.header(headers[nextHead++],at,clock(at))
  }
  assert(records.filter(r=>r.kind==='RPC_EXECUTED').every(r=>r.at>=20000))
  assert(records.some(r=>r.kind==='RPC_UNKNOWN'))
  assert.equal(callbacks.length,0)
  assert.equal(tx.includedBlock,2)
  assert(tx.actual>0n)
  const orphanCost=tx.actual, upper=sender.reserved, identity=tx.intentHash
  sender.reorg(25000,1)
  assert.equal(sender.provisional,0n)
  assert.equal(sender.finalized,0n)
  assert.equal(sender.reserved,upper)
  sender.rpc(26000,clock(26000))
  sender.header(headers[3],36120,clock(36120))
  for(let n=4;n<=6;n++) sender.header(headers[n],headers[n].observedAtMs,clock(headers[n].observedAtMs))
  assert.equal(sender.intents.length,1)
  assert.equal(tx.intentHash,identity)
  assert.equal(tx.orphaned,1)
  assert.equal(sender.finalized,tx.actual)
  assert.equal(sender.reserved,0n)
  assert.equal(sender.provisional,0n)
  assert.equal(records.find(r=>r.kind==='ORPHANED').rollbackWei,orphanCost)
  assert.equal(records.filter(r=>r.kind==='FINALIZED').length,1)
})

test('an invalid signature cannot poison the same logical event when a valid retry arrives later',async()=>{
  const f=await fixture('W1-1',10000),row=f.rows.find(r=>r.checked.valid),logs=[]
  const invalid=await verifyEnvelope({...row.envelope,signature:'0x'+'00'.repeat(65)},f.application)
  assert.equal(invalid.valid,false);assert.equal(invalid.authenticAuthorized,false)
  const engine=new ResearchReplay({...f.plan,censorAtMs:200000},{...coreModel(),finalityLagBlocks:2},f.plan.trace('medium'),
    'blobbus_v1',f.grants,[1],3982n,(kind,value)=>logs.push({kind,...value}),referencePolicy,{id:'healthy',base:'W1-1',faults:[]})
  engine.request(invalid,row.offeredAtMs,row.envelope.expectedEventId)
  engine.request(row.checked,row.offeredAtMs+100,row.envelope.expectedEventId)
  engine.request(row.checked,row.offeredAtMs+200,row.envelope.expectedEventId)
  const result=engine.finish()
  assert.equal(result.requests,3);assert.equal(result.uniqueOffered,1)
  assert.equal(result.blockedLanes,0);assert.equal(result.refusals.INVALID_SIGNATURE,1)
  assert.equal(result.warmup.offered,1);assert.equal(result.warmup.invalidOffered,0);assert.equal(result.warmup.validOffered,1)
  assert.equal(result.warmup.accepted,1);assert.equal(result.warmup.applied,1);assert.equal(result.duplicateResponses,1)
  assert.equal(logs.filter(r=>r.kind==='PREPARED').flatMap(r=>r.eventIds).length,1)
})

test('archive failure changes actual verified availability and censoring; verification-off stays diagnostic with no verified denominator', async () => {
  const f = await fixture('W1-1',110000)
  const failure={id:'archive-test',base:'W1-1',faults:[{kind:'archive-unavailable',atMs:0,durationMs:300000}]}
  const healthy=replay(f,'blob_full_timeout_v1',referencePolicy,undefined,{censorAtMs:200000})
  const blocked=replay(f,'blob_full_timeout_v1',referencePolicy,failure,{censorAtMs:200000})
  assert(healthy.result.warmup.applied>0)
  assert.equal(blocked.result.warmup.applied,0)
  assert.equal(blocked.result.warmup.uniqueFinalized,0)
  assert(blocked.result.warmup.canonicalFinalized>0)
  assert(blocked.result.faultsObserved.ARCHIVE_UNAVAILABLE>0)
  assert.equal(blocked.result.finalizedWei,healthy.result.finalizedWei)
  assert.equal(blocked.result.warmup.applicationCensored,blocked.result.warmup.offered)
  const diagnostic=replay(f,'blobbus_v1',{...referencePolicy,archiveVerification:'off-diagnostic-only'})
  assert(diagnostic.result.warmup.diagnosticApplied>0)
  assert.equal(diagnostic.result.warmup.applied,0)
  assert.equal(diagnostic.result.warmup.uniqueFinalized,0)
  assert.equal(diagnostic.result.readerGuarantee,'DIAGNOSTIC_UNVERIFIED_READER')
  assert(!diagnostic.records.some(r=>r.kind==='VERIFIED_AVAILABLE'))
})

test('all sensitivity controls reach execution: transport/cost wait, alpha, selection, reserve, guard and B6 prefix', async () => {
  const f = await fixture('W1-1',100000)
  const normal=replay(f,'blobbus_v1')
  const immediate=replay(f,'blobbus_v1',{...referencePolicy,costWait:false})
  assert(immediate.records.some(r=>r.kind==='DECISION'&&r.reason==='COST_WAIT_DISABLED'))
  assert(!immediate.records.some(r=>r.kind==='DECISION'&&r.reason==='EXPECTED_SAVINGS'))
  assert.notEqual(immediate.result.finalizedWei,normal.result.finalizedWei)
  for(const transport of ['BLOB','CALLDATA']){
    const r=replay(f,'blobbus_v1',{...referencePolicy,transport})
    assert(r.records.some(v=>v.kind==='PREPARED'))
    assert(r.records.filter(v=>v.kind==='PREPARED').every(v=>v.transport===transport))
  }
  const p=coldPredictor(), hash=bytes32('0x'+'11'.repeat(32))
  const a=observeBin(observeBin(p,0n,100n,1),1n,0n,1)
  const b=observeBin(observeBin(p,0n,100n,5),1n,0n,5)
  assert.equal(a.rate,90n); assert.equal(b.rate,50n)
  assert.deepEqual(observeBin(p,0n,100n),observeBin(p,0n,100n,2))
  const first=observeHead(p,{number:0n,hash},100n,100n,true,2)
  assert.notEqual(observeHead(first,{number:1n,hash},200n,200n,true,1).executionLevel,
    observeHead(first,{number:1n,hash},200n,200n,true,5).executionLevel)
  assert.throws(()=>observeBin(p,0n,1n,0),/INVALID_EWMA_ALPHA/)

  const heads=Array.from({length:4},(_,lane)=>Array.from({length:80},(_,index)=>({
    producer:address('0x'+String(lane%2+1).padStart(40,'0')),
    laneId:bytes32('0x'+String(lane+1).padStart(64,'0')),
    eventId:bytes32('0x'+String(lane*100+index+1).padStart(64,'0')),
    previousEventId:bytes32('0x'+String(index?lane*100+index:0).padStart(64,'0')),
    sequence:BigInt(index+1),effectiveDeadlineMs:lane===0?10500:200000,
    acceptedAtMs:0,marginalBytes:800,
  })))
  const state={round:0n,cursor:null,accounts:[1,2].map(i=>({producer:address('0x'+String(i).padStart(40,'0')),weight:1,deficit:0,lastCreditedRound:-1n,lastLane:null}))}
  const snapshot={prefixes:heads,nowMs:10000,fair:state,score:initialScore(),guardMs:2000,normalReservePercent:20}
  const edf=selectResearch('blobbus_v1',snapshot,{...referencePolicy,selection:'EDF-only'})
  const drr=selectResearch('blobbus_v1',snapshot,{...referencePolicy,selection:'DRR-only'})
  assert(edf.fair.service.every(s=>s.source==='EDF'))
  assert(drr.fair.service.every(s=>s.source==='DRR'))
  assert.notDeepEqual(edf.candidate.records.map(v=>v.eventId),drr.candidate.records.map(v=>v.eventId))
  const reserves=[0,20,40].map(normalReservePercent=>selectResearch('blobbus_v1',snapshot,{...referencePolicy,normalReservePercent}).fair.reserveTarget)
  assert.equal(new Set(reserves).size,3)
  const guards=[1000,2000,5000].map(guardMs=>selectResearch('blobbus_v1',{...snapshot,nowMs:7000},{...referencePolicy,guardMs}).fair.service.filter(s=>s.source==='EDF').length)
  assert(guards[0]===0&&guards[2]>0)
  const b6=[8192,32768,65536,126748].map(b6PrefixBytes=>selectResearch('amfs_adapt_v1',snapshot,{...referencePolicy,b6PrefixBytes}).scoring.scores[0].bytes)
  assert(b6[0]<b6[1]&&b6[1]<b6[2])
  const lane=selectResearch('blobbus_v1',snapshot,{...referencePolicy,selection:'per-lane-negative-control'})
  assert(lane.fair.state.accounts.length>state.accounts.length)
  assert(lane.fair.service.every(s=>s.producer===heads.flat().find(h=>h.eventId===s.eventId).producer))
})

test('adverse inputs get separate manifest hashes and change prices, tail intensity or resource ceilings explicitly', async () => {
  const args=['W1-1','1','pseudorandom','medium','blobbus_v1']
  const reference=await experimentProfile(args)
  const rise=await experimentProfile(args,{experiment:'adverse-monotone-price-rise'})
  const tail=await experimentProfile(args,{experiment:'adverse-long-sparse-tail'})
  const budget=await experimentProfile(args,{experiment:'adverse-budget-starvation'})
  assert.equal(new Set([reference,rise,tail,budget].map(p=>p.manifest.research.experimentSha256)).size,4)
  assert.notEqual(rise.manifest.traceSha256,reference.manifest.traceSha256)
  assert(rise.trace.every((h,i)=>!i||BigInt(h.baseFeePerGas)>BigInt(rise.trace[i-1].baseFeePerGas)))
  assert.equal(tail.row.sparseTail.fromMs,600000)
  const {offered}=await import('../dist/workload.js')
  const original=[...offered(reference.row,1,1920000,reference.plan.version)]
  const transformed=[...offered(tail.row,1,1920000,tail.plan.version)]
  assert.deepEqual(transformed.filter(r=>r.offeredAtMs<600000),original.filter(r=>r.offeredAtMs<600000))
  assert(transformed.filter(r=>r.offeredAtMs>=600000).length<original.filter(r=>r.offeredAtMs>=600000).length/20)
  assert(BigInt(budget.plan.resources.totalBudgetWei)<BigInt(reference.plan.resources.totalBudgetWei))
})

test('fresh versioned run has immutable input/provenance, independent ledger audit, byte replay and tamper detection', async () => {
  const base=await mkdtemp(join(tmpdir(),'bb-research-test-')), dir=join(base,'run')
  try{
    const args=['W1-01','1','pseudorandom','medium','blobbus_v1']
    const profile=await experimentProfile(args,{experiment:'transport-calldata'})
    const preview=await previewExperiment(profile)
    const run=await runExperiment([...args,dir,'--experiment','transport-calldata'])
    assert.equal(run.inputDigest,preview.workload.offeredRowsSha256)
    assert.equal(run.manifestSha256,preview.manifestSha256)
    assert.equal(run.source,'SIMULATED_EXOGENOUS')
    const verified=await verifyCore(dir)
    assert.equal(verified.verified,true)
    assert.equal(verified.independentLedger,true)
    assert.equal(verified.resultSha256,run.resultSha256)
    const saved=await readFile(join(dir,'result.json'))
    const rows=gunzipSync(await readFile(join(dir,'blobbus_v1.jsonl.gz'))).toString().trimEnd().split('\n').map(JSON.parse)
    const mined=rows.find(r=>r.kind==='CHAIN_INCLUDED')
    mined.actualWei=String(BigInt(mined.actualWei)+1n)
    const corrupt=join(base,'corrupt.jsonl.gz')
    await writeFile(corrupt,gzipSync(rows.map(r=>JSON.stringify(r)+'\n').join('')))
    await assert.rejects(auditResearchLedger(corrupt,profile,JSON.parse(saved).results[0]),/RESEARCH_RECEIPT_ARITHMETIC/)
    await appendFile(join(dir,'blobbus_v1.jsonl.gz'),Uint8Array.of(0))
    await assert.rejects(verifyCore(dir),/RESEARCH_JOURNAL_HASH_MISMATCH/)
    assert.deepEqual(await readFile(join(dir,'result.json')),saved)
  }finally{await rm(base,{recursive:true,force:true})}
})

test('a complete one-command ablation pair checks matched inputs and refuses a savings ratio for unresolved debits',async()=>{
  const base=await mkdtemp(join(tmpdir(),'bb-experiment-pair-'))
  try{
    const result=await runExperimentPair(['W1-01','1','pseudorandom','medium','blobbus_v1','costWait-false',join(base,'pair')])
    assert.equal(result.independentLedgerAndReplay,true)
    assert.equal(result.statisticalClaim,'NONE_SINGLE_PAIR')
    assert.equal(result.rows[0].comparison.sameOfferedCohort,true)
    assert.equal(result.rows[0].affectedFactor,'costWait')
    assert.equal(result.rows[0].comparison.costClaimAllowed,false)
    assert.equal(result.rows[0].finalizedCostRatio,null)
    assert.equal(result.rows[0].referencePolicy.costWait,true)
    assert.equal(result.rows[0].variantPolicy.costWait,false)
    assert(await readFile(join(base,'pair','comparison.json')))
  }finally{await rm(base,{recursive:true,force:true})}
})

test('future fees, arrivals and failures cannot influence earlier research decisions',async()=>{
  const f=await fixture('W1-1',50000),cut=30000
  function prefix(change){
    const rows=[],trace=f.plan.trace('medium').map(h=>change&&h.observedAtMs>cut?{...h,baseFeePerGas:'999999999999'}:h)
    const engine=new ResearchReplay({...f.plan,censorAtMs:60000},coreModel(),trace,'blobbus_v1',f.grants,[1],3982n,
      (kind,row)=>{if(kind!=='EVENT'&&row.at<=cut)rows.push({kind,...row})},referencePolicy,
      {id:'test',base:'W1-1',faults:change?[{kind:'rpc-unavailable',atMs:cut+1,durationMs:20000}]:[]})
    for(const r of f.rows)if(!change||r.offeredAtMs<=cut)engine.request(r.checked,r.offeredAtMs,r.envelope.expectedEventId)
    engine.finish();return rows
  }
  assert.deepEqual(prefix(false),prefix(true))
})
