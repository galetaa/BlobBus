import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { researchCapabilities, researchCatalog, researchPreflightCommand, researchStartCommand, researchStopCommand,
  researchPreview, researchProgress, researchReport, researchSelection, researchVerification,
  type ResearchSelection, type ResearchRunView } from '@blobbus/config/benchmark-research'
import { decideTerminal, syncDirectory } from '../../benchmark-runner/dist/core-stop.js'
import { workerState } from '../../benchmark-runner/dist/core-worker.js'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'
import { benchmarkDirectory, reviewStorage } from './benchmark-storage.js'
import { benchmarkWorker } from './benchmark-worker.js'
import { ResearchJournal } from './benchmark-research-store.js'

type User = Awaited<ReturnType<DashboardAuth['session']>>
const cli = fileURLToPath(new URL('../../benchmark-runner/dist/cli.js',import.meta.url))
const managed = fileURLToPath(new URL('../../benchmark-runner/dist/managed-research.js',import.meta.url))
const execute = promisify(execFile)
const digest=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex')
const empty=z.strictObject({}), id=z.strictObject({runId:z.uuid()}), reviewId=z.strictObject({reviewId:z.uuid()})
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const errorCode=z.string().regex(/^[A-Z][A-Z0-9_]{1,100}$/)
const marker=z.union([
  z.strictObject({status:z.literal('FAILED'),error:errorCode,verification:z.strictObject({status:z.literal('UNAVAILABLE')})}),
  z.strictObject({status:z.enum(['COMPLETED','STOPPED']),resultSha256:hash,reportSha256:hash,error:errorCode.nullable(),verification:researchVerification}),
])
export const researchLimits={
  seed:'1',content:'pseudorandom',fee:'medium',maxBudgetWei:'1000000000000000000000000',
  maxOffered:10000,maxPolicyOffers:30000,maxParallelRuns:1,maxRunMs:600000,maxOutputBytes:268435456,reviewExpiresMs:1800000,
} as const
async function runner(args:string[],signal?:AbortSignal){
  const {stdout}=await execute(process.execPath,['--max-old-space-size=512',cli,...args],{
    encoding:'buffer',maxBuffer:1048576,timeout:120000,killSignal:'SIGTERM',env:{NODE_ENV:'production',TZ:'UTC'},...(signal?{signal}:{}),
  })
  return stdout
}
function selectionArgs(s:ResearchSelection){return [s.profileId,s.seed,s.content,s.fee,s.preset,'--experiment',s.experiment,'--budget-wei',s.budgetLimitWei]}
async function optional(path:string,max:number){
  try{
    const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    try{const info=await fd.stat();if(!info.isFile()||info.size>max||info.uid!==process.getuid?.()||(info.mode&0o077))throw Error('RESEARCH_FILE_INVALID');return await fd.readFile()}
    finally{await fd.close()}
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}
}
function verifyHashField(raw:Record<string,unknown>,field:string){
  const {[field]:expected,...body}=raw
  if(typeof expected!=='string'||digest(JSON.stringify(body))!==expected)throw Error('RESEARCH_DIGEST_MISMATCH')
}
export function researchBenchmarkRoutes(api:FastifyInstance,auth:DashboardAuth,token:(r:FastifyRequest)=>string|undefined){
  const app=auth.manifest.appId,stand=auth.manifest.digest,root=join(benchmarkDirectory(stand),'research')
  let journal:ResearchJournal|undefined,catalogPromise:Promise<z.infer<typeof researchCatalog>>|undefined
  const children=new Set<string>()
  function store(){if(!journal)throw new AuthError(503,'RESEARCH_STORAGE_UNAVAILABLE');return journal}
  function authorize(user:User,write=false){
    if(!user.appIds.includes(app)||!user.scopes.includes('benchmarks:read')||(write&&!['owner','operator','benchmark_runner'].includes(user.role)))
      throw new AuthError(403,'SCOPE_DENIED')
  }
  function own(actor:string,user:User,write=false){
    if(actor!==user.userId&&(write||!user.scopes.includes('operations:read')))throw new AuthError(404,'RESEARCH_ITEM_NOT_FOUND')
  }
  function csrf(r:FastifyRequest){return typeof r.headers['x-csrf-token']==='string'?r.headers['x-csrf-token']:''}
  function key(r:FastifyRequest){return z.uuid().parse(r.headers['idempotency-key'])}
  function requestDigest(action:string,body:unknown){return digest(JSON.stringify([app,stand,action,body]))}
  async function catalog(){
    catalogPromise??=runner(['experiment','list']).then(bytes=>{
      const raw=parseExactJson(bytes,1048576) as Record<string,unknown>
      const value=researchCatalog.parse(raw);verifyHashField(raw,'catalogSha256');return value
    }).catch(()=>{catalogPromise=undefined;throw new AuthError(503,'RESEARCH_CATALOG_UNAVAILABLE')})
    return catalogPromise
  }
  async function validate(s:ResearchSelection){
    if(BigInt(s.budgetLimitWei)>BigInt(researchLimits.maxBudgetWei))throw new AuthError(422,'RESEARCH_BUDGET_LIMIT')
    const selected=(await catalog()).variants.find(v=>v.id===s.experiment)!
    if((s.preset!=='paired'&&!selected.targetPresets.includes(s.preset))||(/^W[67]-/.test(s.profileId)&&selected.adverse!==null))
      throw new AuthError(422,'INVALID_RESEARCH_COMBINATION')
  }
  api.addHook('onReady',async()=>{
    try{journal=new ResearchJournal(root,app+'/'+stand)}catch{api.log.warn('Research benchmark storage unavailable')}
  })
  async function reviewNext(signal:AbortSignal){
    const review=store().nextReview()
    if(!review)return false
    store().updateReview({...review,status:'RUNNING'})
    try{
      const bytes=await runner(['dry-run','core',...selectionArgs(review.selection)],signal)
      const raw=parseExactJson(bytes,1048576) as Record<string,unknown>,preview=researchPreview.parse(raw)
      verifyHashField(raw,'previewSha256')
      const manifest=raw.manifest as Record<string,unknown>
      if(digest(JSON.stringify(manifest)+'\n')!==preview.manifestSha256)throw Error('RESEARCH_MANIFEST_PIN_MISMATCH')
      if(preview.manifest.scenario!==review.selection.profileId||String(preview.manifest.seed)!==review.selection.seed
        ||preview.manifest.research.experiment.id!==review.selection.experiment)throw Error('RESEARCH_REVIEW_MISMATCH')
      if(preview.workload.offered>researchLimits.maxOffered||preview.workload.offered*preview.policies.length>researchLimits.maxPolicyOffers)
        throw Error('RESEARCH_WORKLOAD_LIMIT')
      if((await reviewStorage(root,BigInt(preview.workload.cohortGzipBytes+16777216))).state!=='AVAILABLE')throw Error('RESEARCH_STORAGE_UNAVAILABLE')
      store().updateReview({...review,status:'READY',preview,finishedAt:new Date().toISOString()})
    }catch(error){
      if(signal.aborted)return false
      const code=error instanceof Error?error.message:''
      store().updateReview({...review,status:'FAILED',finishedAt:new Date().toISOString(),error:
        ['RESEARCH_WORKLOAD_LIMIT','RESEARCH_STORAGE_UNAVAILABLE'].includes(code)?code:'RESEARCH_PREFLIGHT_FAILED'})
    }
    return true
  }
  async function observeRun(run:ResearchRunView,launch:boolean){
    if(!['PREPARING','RUNNING','STOPPING'].includes(run.lifecycle))return run
    const dir=join(root,run.runId),out=join(dir,'output')
    const fail=(error:string)=>{
      const next={...store().run(run.runId),lifecycle:'FAILED' as const,finishedAt:new Date().toISOString(),error,
        verification:{status:'UNAVAILABLE' as const,resultSha256:null,checkedAt:null,error:null}}
      store().updateRun(next);return next
    }
    try{
      const bytes=await optional(join(dir,'outcome.json'),4096)
      const progressBytes=await optional(join(out,'progress.json'),131072)
      const progress=progressBytes?researchProgress.parse(parseExactJson(progressBytes,131072)):run.progress
      if(bytes){
        const outcome=marker.parse(parseExactJson(bytes,4096))
        if(outcome.status==='FAILED')return fail(outcome.error)
        const reportBytes=await optional(join(dir,'report.json'),1048576)
        if(!reportBytes||digest(reportBytes)!==outcome.reportSha256)throw Error('RESEARCH_REPORT_INVALID')
        const report=researchReport.parse(parseExactJson(reportBytes,1048576)),review=store().review(run.reviewId)
        if(report.resultSha256!==outcome.resultSha256||report.result.status!==outcome.status
          ||report.result.manifestSha256!==review.preview?.manifestSha256
          ||(report.result.stop?.phase!=='GENERATING'&&report.result.inputDigest!==review.preview?.workload.offeredRowsSha256)
          ||outcome.verification.resultSha256!==outcome.resultSha256)throw Error('RESEARCH_RESULT_PIN_MISMATCH')
        const next:ResearchRunView={...store().run(run.runId),lifecycle:outcome.status,progress,
          startedAt:progress?.startedAt??run.startedAt,finishedAt:new Date().toISOString(),error:outcome.error,
          resultSha256:outcome.resultSha256,verification:outcome.verification,
          reportUrl:'/bff/v1/research-benchmarks/runs/'+run.runId+'/report'}
        store().updateRun(next,report);return next
      }
      if(progress)store().updateRun({...store().run(run.runId),lifecycle:'RUNNING',progress,startedAt:progress.startedAt})
      if(!launch)return store().run(run.runId)
      if((await reviewStorage(root,16777216n)).state!=='AVAILABLE')return fail('RESEARCH_STORAGE_UNAVAILABLE')
      await mkdir(dir,{recursive:true,mode:0o700});syncDirectory(root)
      const info=await lstat(dir)
      if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid?.()||(info.mode&0o077))return fail('RESEARCH_STORAGE_UNAVAILABLE')
      if(store().stopped(run.runId))decideTerminal(dir,'STOP')
      const review=store().review(run.reviewId)
      if(!review.preview)throw Error('RESEARCH_REVIEW_MISSING')
      const request=Buffer.from(JSON.stringify({selection:run.selection,preview:review.preview,maxRunMs:researchLimits.maxRunMs,maxOutputBytes:researchLimits.maxOutputBytes})+'\n')
      const existing=await optional(join(dir,'request.json'),1048576)
      if(existing&&!existing.equals(request))throw Error('RESEARCH_REQUEST_CHANGED')
      if(!existing){
        await writeFile(join(dir,'request.json.tmp'),request,{flag:'wx',mode:0o600,flush:true})
        await rename(join(dir,'request.json.tmp'),join(dir,'request.json'));syncDirectory(dir)
      }
      if(!children.has(run.runId)&&workerState(dir)!=='LIVE'){
        children.add(run.runId)
        const child=spawn('flock',['--nonblock','--conflict-exit-code','75',join(dir,'worker.lock'),process.execPath,'--max-old-space-size=512',managed,dir],{
          detached:true,stdio:'ignore',env:{NODE_ENV:'production',TZ:'UTC',PATH:'/usr/bin:/bin'},
        })
        child.once('error',()=>{children.delete(run.runId);if(journal)fail('RESEARCH_WORKER_UNAVAILABLE')})
        child.once('exit',(code)=>{
          children.delete(run.runId)
          void (async()=>{
            if(!journal)return
            if(code!==0&&code!==75&&workerState(dir)!=='LIVE'&&!await optional(join(dir,'outcome.json'),4096)
              &&!await optional(join(out,'result.json'),1048576)){
              const current=store().run(run.runId)
              if(['PREPARING','RUNNING','STOPPING'].includes(current.lifecycle))fail('RESEARCH_WORKER_EXITED')
            }
            wake()
          })().catch(()=>api.log.warn('Research worker observation unavailable'))
        })
        child.unref()
      }
      return store().run(run.runId)
    }catch(error){
      const code=(error as NodeJS.ErrnoException).code
      if(['EACCES','EIO','ENOSPC','EROFS'].includes(code??''))return fail('RESEARCH_STORAGE_UNAVAILABLE')
      return fail('RESEARCH_RESULT_INVALID')
    }
  }
  const wake=benchmarkWorker(api,auth.pool,'research-benchmarks/'+app+'/'+stand,async(_c,signal)=>{
    if(!journal)return false
    const run=store().activeRun()
    if(run)await observeRun(run,true)
    return reviewNext(signal)
  })
  api.addHook('onClose',async()=>{journal?.close();journal=undefined})
  const prefix='/bff/v1/research-benchmarks'
  api.get(prefix+'/catalog',(r)=>auth.asSession(token(r),async(_c,u)=>{
    authorize(u);empty.parse(r.query)
    return researchCapabilities.parse({version:'bb1-research-api-v1',catalog:await catalog(),allowedProfiles:researchSelection.shape.profileId.options,
      limits:researchLimits,canRun:!!journal&&['owner','operator','benchmark_runner'].includes(u.role),evidenceClass:'LOCAL_SIMULATION',purpose:'DIAGNOSTIC_SMOKE'})
  }))
  api.post(prefix+'/preflights',async(r,reply)=>{
    const view=await auth.asSession(token(r),async(_c,u)=>{
      authorize(u,true);empty.parse(r.query);const body=researchPreflightCommand.parse(r.body)
      const {reason,...selection}=body
      await validate(selection)
      return store().createReview(u.userId,key(r),requestDigest('PREFLIGHT',body),selection,researchLimits.reviewExpiresMs,reason)
    },csrf(r));wake();return reply.code(202).send(view)
  })
  api.get(prefix+'/preflights/:reviewId',(r)=>auth.asSession(token(r),async(_c,u)=>{
    authorize(u);empty.parse(r.query);const view=store().review(reviewId.parse(r.params).reviewId);own(view.actorId,u);return view
  }))
  api.post(prefix+'/runs',async(r,reply)=>{
    const view=await auth.asSession(token(r),async(_c,u)=>{
      authorize(u,true);empty.parse(r.query);const body=researchStartCommand.parse(r.body)
      return store().start(u.userId,key(r),requestDigest('START',body),body.reviewId,body.previewSha256,body.reason)
    },csrf(r));wake();return reply.code(202).send(view)
  })
  api.get(prefix+'/runs',(r)=>auth.asSession(token(r),async(_c,u)=>{
    authorize(u);empty.parse(r.query)
    const runs=store().list(u.userId,u.scopes.includes('operations:read'))
    return {items:await Promise.all(runs.map(run=>observeRun(run,false)))}
  }))
  api.get(prefix+'/runs/:runId',(r)=>auth.asSession(token(r),async(_c,u)=>{
    authorize(u);empty.parse(r.query);const run=store().run(id.parse(r.params).runId);own(run.actorId,u);return observeRun(run,false)
  }))
  api.post(prefix+'/runs/:runId/stop',async(r,reply)=>{
    const view=await auth.asSession(token(r),async(_c,u)=>{
      authorize(u,true);empty.parse(r.query);const runId=id.parse(r.params).runId,body=researchStopCommand.parse(r.body)
      const run=store().run(runId);own(run.actorId,u,true);await observeRun(run,false)
      return store().stop(runId,u.userId,key(r),requestDigest('STOP',{runId,...body}),body.reason)
    },csrf(r))
    try{
      const directory=join(root,view.runId),info=await lstat(directory)
      if(info.isDirectory()&&!info.isSymbolicLink()&&info.uid===process.getuid?.()&&!(info.mode&0o077))decideTerminal(directory,'STOP')
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')api.log.warn('Research stop waits for storage recovery')}
    wake();return reply.code(202).send(view)
  })
  api.get(prefix+'/runs/:runId/report',(r)=>auth.asSession(token(r),async(_c,u)=>{
    authorize(u);empty.parse(r.query);const run=store().run(id.parse(r.params).runId);own(run.actorId,u);await observeRun(run,false)
    return store().report(run.runId)
  }))
  api.get(prefix+'/runs/:runId/report/download',async(r,reply)=>{
    const file=await auth.asSession(token(r),async(_c,u)=>{
      authorize(u);const {sha256}=z.strictObject({sha256:hash}).parse(r.query),run=store().run(id.parse(r.params).runId);own(run.actorId,u)
      const report=store().report(run.runId)
      if(report.resultSha256!==sha256||run.resultSha256!==sha256)throw new AuthError(409,'RESEARCH_RESULT_PIN_MISMATCH')
      const body=Buffer.from(JSON.stringify(report)+'\n');return {body,runId:run.runId,sha:digest(body)}
    })
    return reply.type('application/json').header('Content-Disposition',`attachment; filename="research-${file.runId}.json"`)
      .header('Content-Length',file.body.length).header('Content-Digest','sha-256=:'+Buffer.from(file.sha,'hex').toString('base64')+':').send(file.body)
  })
}
