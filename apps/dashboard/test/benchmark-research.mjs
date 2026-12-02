import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import process from 'node:process'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { researchCapabilities, researchPreflight, researchRunView, researchReport } from '@blobbus/config/benchmark-research'
import { manifest } from '../../demo-producer/test/support.mjs'
import { DashboardAuth } from '../dist/auth.js'
import { Passwords } from '../dist/password.js'
import { OwnerUsers } from '../dist/users.js'
import { dashboardServer, browserOrigin } from '../dist/server.js'

// Real PostgreSQL sessions/RBAC plus real detached Node replay workers. No chain
// connection is configured and the assertions make no paid-network claim.
test('research BFF preserves scoped, idempotent runs across restart, safely stops and exports pinned verified evidence', {timeout:180000}, async t=>{
  process.env.BB_BENCHMARK_RUN_DIR=join(process.env.BB_TEST_PG_RUN_DIR??process.env.BB_AUDIT_PG_RUN_DIR??process.env.PGHOST,'research-bff-runs')
  const owner=new pg.Pool({user:'bb_test_migrator'}),control=new pg.Pool({user:'bb_test_control'})
  t.after(()=>Promise.all([owner.end(),control.end()]))
  await migrateStore(owner,'control')
  const passwords=await Passwords.create(),auth=new DashboardAuth(control,passwords,randomBytes(32),manifest)
  const password=randomBytes(24).toString('hex')
  const ownerId=await auth.bootstrap({login:'research.owner',displayName:'Research owner',scopes:['benchmarks:read','operations:read'],appIds:[manifest.appId],jobGrants:[]},password)
  await owner.query(`INSERT INTO control.users(login,normalized_login,display_name,password_hash,password_parameters,role,status,app_ids,scopes,job_grants)
    SELECT 'research.other','research.other','Other researcher',password_hash,password_parameters,'benchmark_runner','ACTIVE',app_ids,ARRAY['benchmarks:read'],'[]'::jsonb FROM control.users WHERE id=$1`,[ownerId])
  await owner.query(`INSERT INTO control.users(login,normalized_login,display_name,password_hash,password_parameters,role,status,app_ids,scopes,job_grants)
    SELECT 'research.viewer','research.viewer','Viewer',password_hash,password_parameters,'viewer','ACTIVE',app_ids,ARRAY['benchmarks:read'],'[]'::jsonb FROM control.users WHERE id=$1`,[ownerId])
  const session=await auth.login('research.owner',password,'fixture-owner',undefined)
  const other=await auth.login('research.other',password,'fixture-other',undefined)
  const viewer=await auth.login('research.viewer',password,'fixture-viewer',undefined)
  const origin='https://research.example.test',cookieName=browserOrigin(origin).cookie
  const users=new OwnerUsers(auth,randomBytes(32)),jobs=new JobDraftClient('http://127.0.0.1:1',randomBytes(32).toString('hex'))
  let api=dashboardServer(auth,jobs,origin,users)
  await api.ready();t.after(()=>api.close())
  const prefix='/bff/v1/research-benchmarks'
  const request=(method,path,payload,actor=session,headers={})=>api.inject({method,url:prefix+path,headers:{
    cookie:cookieName+'='+actor.token,origin,'x-csrf-token':actor.view.csrfToken,...headers,
  },...(payload===undefined?{}:{payload})})
  const post=(path,body,key=randomUUID(),actor=session,headers={})=>request('POST',path,body,actor,{'idempotency-key':key,...headers})
  async function until(path,predicate,timeout=90000){
    const end=Date.now()+timeout
    while(Date.now()<end){
      const response=await request('GET',path)
      assert.equal(response.statusCode,200,response.body)
      const value=response.json()
      if(predicate(value))return value
      await delay(150)
    }
    assert.fail('research operation timed out: '+path)
  }
  const caps=researchCapabilities.parse((await request('GET','/catalog')).json())
  assert(caps.canRun);assert.equal(caps.catalog.variants.length,24);assert.equal(caps.purpose,'DIAGNOSTIC_SMOKE')
  const body={profileId:'W1-01',seed:'1',content:'pseudorandom',fee:'medium',preset:'blobbus_v1',experiment:'reference',budgetLimitWei:caps.limits.maxBudgetWei,reason:'Deterministic coursework integration evidence'}
  assert.equal((await post('/preflights',body,randomUUID(),session,{'x-csrf-token':''})).statusCode,403)
  assert.equal((await post('/preflights',body,randomUUID(),viewer)).statusCode,403)
  assert.equal((await post('/preflights',{...body,rpc:'http://untrusted.invalid'})).statusCode,400)
  assert.equal((await post('/preflights',{...body,seed:'2001'})).statusCode,400)
  assert.equal((await post('/preflights',{...body,budgetLimitWei:String(BigInt(body.budgetLimitWei)+1n)})).statusCode,422)
  const reviewKey=randomUUID(),created=await post('/preflights',body,reviewKey)
  assert.equal(created.statusCode,202,created.body)
  const reviewId=researchPreflight.parse(created.json()).reviewId
  assert.equal((await post('/preflights',body,reviewKey)).json().reviewId,reviewId)
  assert.equal((await post('/preflights',{...body,reason:'changed'},reviewKey)).statusCode,409)
  assert.equal((await request('GET','/preflights/'+reviewId,undefined,other)).statusCode,404)
  const review=researchPreflight.parse(await until('/preflights/'+reviewId,r=>['READY','FAILED'].includes(r.status)))
  assert.equal(review.status,'READY',JSON.stringify(review))
  const start={reviewId,previewSha256:review.preview.previewSha256,reason:'Run the reviewed model only'},startKey=randomUUID()
  assert.equal((await post('/runs',start,randomUUID(),other)).statusCode,404)
  assert.equal((await post('/runs',{...start,previewSha256:'0'.repeat(64)})).statusCode,409)
  const started=await post('/runs',start,startKey)
  assert.equal(started.statusCode,202,started.body)
  const runId=researchRunView.parse(started.json()).runId
  assert.equal((await post('/runs',start,startKey)).json().runId,runId)
  assert.equal((await post('/runs',{...start,reason:'different'},startKey)).statusCode,409)
  assert.equal((await request('GET','/runs/'+runId,undefined,other)).statusCode,404)
  assert.equal((await post('/runs/'+runId+'/stop',{reason:'unauthorized stop'},randomUUID(),other)).statusCode,404)
  await api.close();api=dashboardServer(auth,jobs,origin,users);await api.ready()
  const finished=researchRunView.parse(await until('/runs/'+runId,r=>['COMPLETED','STOPPED','FAILED'].includes(r.lifecycle)))
  assert.equal(finished.lifecycle,'COMPLETED',JSON.stringify(finished))
  assert.equal(finished.verification.status,'VERIFIED',JSON.stringify(finished))
  const reportResponse=await request('GET','/runs/'+runId+'/report')
  assert.equal(reportResponse.statusCode,200,reportResponse.body)
  const report=researchReport.parse(reportResponse.json())
  assert.equal(report.resultSha256,finished.resultSha256)
  assert.equal(report.manifest.research.experiment.id,'reference')
  assert.equal(report.result.results[0].readerGuarantee,'MODELED_VERIFIED_READER')
  assert.equal(report.result.results[0].steady.applied+report.result.results[0].steady.applicationCensored,report.result.results[0].steady.offered)
  assert.equal((await request('GET','/runs/'+runId+'/report/download?sha256='+'0'.repeat(64))).statusCode,409)
  const download=await request('GET','/runs/'+runId+'/report/download?sha256='+finished.resultSha256)
  assert.equal(download.statusCode,200,download.body)
  assert.match(download.headers['content-disposition'],/^attachment; filename="research-/)
  assert.match(download.headers['content-digest'],/^sha-256=:/)
  assert(!download.body.includes(process.env.BB_BENCHMARK_RUN_DIR))
  assert.equal((await request('GET','/runs',undefined,other)).json().items.length,0)
  assert.equal((await request('GET','/runs')).json().items.length,1)
  const stoppedStart=await post('/runs',{...start,reason:'Exercise durable graceful stop'})
  assert.equal(stoppedStart.statusCode,202,stoppedStart.body)
  const stoppedId=stoppedStart.json().runId,stopKey=randomUUID(),stopBody={reason:'Stop before further offered work'}
  const stopping=await post('/runs/'+stoppedId+'/stop',stopBody,stopKey)
  assert.equal(stopping.statusCode,202,stopping.body)
  assert.equal((await post('/runs/'+stoppedId+'/stop',stopBody,stopKey)).json().runId,stoppedId)
  const stopped=researchRunView.parse(await until('/runs/'+stoppedId,r=>['COMPLETED','STOPPED','FAILED'].includes(r.lifecycle)))
  assert.equal(stopped.lifecycle,'STOPPED',JSON.stringify(stopped))
  assert.equal(stopped.verification.status,'VERIFIED',JSON.stringify(stopped))
  const stoppedReport=researchReport.parse((await request('GET','/runs/'+stoppedId+'/report')).json())
  assert.equal(stoppedReport.result.status,'STOPPED')
  assert(stoppedReport.result.stop)
  assert.equal(stoppedReport.result.results[0].completeness,'CENSORED')
  if (process.env.BB_TEST_RESEARCH_BROWSER === '1') {
    await api.close()
    const { checkResearchBrowser } = await import('./research-browser.mjs')
    await checkResearchBrowser({ t, auth, users, jobs, password, other })
  }
})
