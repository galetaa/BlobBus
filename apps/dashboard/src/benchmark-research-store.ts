import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { transaction } from '@blobbus/db/sqlite'
import { researchPreflight, researchRunView, researchReport,
  type ResearchPreflight, type ResearchRunView, type ResearchReport, type ResearchSelection } from '@blobbus/config/benchmark-research'
import { AuthError } from './password.js'

const schema = `
CREATE TABLE metadata(version INTEGER PRIMARY KEY CHECK(version=1), digest TEXT NOT NULL, scope TEXT NOT NULL) STRICT;
CREATE TABLE reviews(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, status TEXT NOT NULL,
 created_ms INTEGER NOT NULL, state TEXT NOT NULL CHECK(json_valid(state))) STRICT;
CREATE UNIQUE INDEX one_review_per_actor ON reviews(actor_id) WHERE status IN('PENDING','RUNNING');
CREATE TABLE runs(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, review_id TEXT NOT NULL REFERENCES reviews(id),
 active INTEGER NOT NULL CHECK(active IN(0,1)), stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN(0,1)),
 state TEXT NOT NULL CHECK(json_valid(state)), report TEXT CHECK(report IS NULL OR json_valid(report))) STRICT;
CREATE UNIQUE INDEX one_active_research_run ON runs(active) WHERE active=1;
CREATE TABLE commands(actor_id TEXT NOT NULL, action TEXT NOT NULL, key TEXT NOT NULL,
 digest TEXT NOT NULL, target_id TEXT NOT NULL, created_ms INTEGER NOT NULL, reason TEXT NOT NULL,
 PRIMARY KEY(actor_id,action,key)) STRICT;
`
const schemaDigest = createHash('sha256').update(schema).digest('hex'), applicationId = 0x42425231
const active = (r: ResearchRunView) => ['PREPARING','RUNNING','STOPPING'].includes(r.lifecycle)
export class ResearchJournal {
  readonly db: DatabaseSync
  constructor(directory: string, scope: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new AuthError(503,'RESEARCH_STORAGE_UNAVAILABLE')
    const path = join(directory,'research.sqlite')
    try { closeSync(openSync(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o600)) }
    catch(error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    try { const stat=fstatSync(fd); if(!stat.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077))throw new AuthError(503,'RESEARCH_STORAGE_UNAVAILABLE') }
    finally {closeSync(fd)}
    this.db=new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;')
      if(this.db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode!=='wal')throw Error('RESEARCH_WAL_UNAVAILABLE')
      transaction(this.db,()=>{
        const version=this.db.prepare('PRAGMA user_version').get()?.user_version,app=this.db.prepare('PRAGMA application_id').get()?.application_id
        if(version===0&&app===0&&!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()){
          this.db.exec(schema);this.db.prepare('INSERT INTO metadata VALUES(1,?,?)').run(schemaDigest,scope)
          this.db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=1;`)
        }else{
          const metadata=this.db.prepare('SELECT digest,scope FROM metadata WHERE version=1').get()
          if(version!==1||app!==applicationId||metadata?.digest!==schemaDigest||metadata.scope!==scope)throw Error('RESEARCH_JOURNAL_SCOPE_MISMATCH')
        }
      })
    }catch(error){this.db.close();throw error}
  }
  private previous(actor:string,action:string,key:string,digest:string){
    const row=this.db.prepare('SELECT digest,target_id FROM commands WHERE actor_id=? AND action=? AND key=?').get(actor,action,key)
    if(!row)return null
    if(row.digest!==digest)throw new AuthError(409,'IDEMPOTENCY_KEY_REUSED')
    return String(row.target_id)
  }
  private command(actor:string,action:string,key:string,digest:string,target:string,reason:string){
    const count=this.db.prepare('SELECT count(*) n FROM commands WHERE actor_id=? AND created_ms>?').get(actor,Date.now()-60000)
    if(Number(count?.n)>=30)throw new AuthError(429,'RESEARCH_RATE_LIMITED')
    this.db.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)').run(actor,action,key,digest,target,Date.now(),reason)
  }
  createReview(actor:string,key:string,digest:string,selection:ResearchSelection,expiresMs:number,reason:string):ResearchPreflight{
    return transaction(this.db,()=>{
      const old=this.previous(actor,'PREFLIGHT',key,digest)
      if(old)return this.review(old)
      if(this.db.prepare("SELECT 1 FROM reviews WHERE actor_id=? AND status IN('PENDING','RUNNING')").get(actor))throw new AuthError(409,'RESEARCH_PREFLIGHT_BUSY')
      const view:ResearchPreflight={reviewId:randomUUID(),actorId:actor,status:'PENDING',selection,createdAt:new Date().toISOString(),
        finishedAt:null,expiresAt:new Date(Date.now()+expiresMs).toISOString(),preview:null,error:null,evidenceClass:'LOCAL_SIMULATION',purpose:'DIAGNOSTIC_SMOKE'}
      this.command(actor,'PREFLIGHT',key,digest,view.reviewId,reason)
      this.db.prepare('INSERT INTO reviews VALUES(?,?,?,?,?)').run(view.reviewId,actor,view.status,Date.now(),JSON.stringify(view))
      return view
    })
  }
  review(id:string):ResearchPreflight{
    const row=this.db.prepare('SELECT state FROM reviews WHERE id=?').get(id)
    if(!row)throw new AuthError(404,'RESEARCH_PREFLIGHT_NOT_FOUND')
    return researchPreflight.parse(JSON.parse(String(row.state)))
  }
  nextReview():ResearchPreflight|null{
    const row=this.db.prepare("SELECT id FROM reviews WHERE status IN('PENDING','RUNNING') ORDER BY created_ms,id LIMIT 1").get()
    return row?this.review(String(row.id)):null
  }
  updateReview(view:ResearchPreflight){
    researchPreflight.parse(view)
    if(this.db.prepare('UPDATE reviews SET state=?,status=? WHERE id=?').run(JSON.stringify(view),view.status,view.reviewId).changes!==1)throw Error('RESEARCH_REVIEW_LOST')
  }
  start(actor:string,key:string,digest:string,reviewId:string,previewSha256:string,reason:string):ResearchRunView{
    return transaction(this.db,()=>{
      const old=this.previous(actor,'START',key,digest)
      if(old)return this.run(old)
      const review=this.review(reviewId)
      if(review.actorId!==actor)throw new AuthError(404,'RESEARCH_PREFLIGHT_NOT_FOUND')
      if(review.status!=='READY'||!review.preview||review.preview.previewSha256!==previewSha256||Date.parse(review.expiresAt)<=Date.now())
        throw new AuthError(409,'STALE_RESEARCH_PREFLIGHT')
      if(this.db.prepare('SELECT 1 FROM runs WHERE active=1').get())throw new AuthError(409,'RESEARCH_RUN_BUSY')
      const view:ResearchRunView={runId:randomUUID(),reviewId,actorId:actor,selection:review.selection,lifecycle:'PREPARING',
        createdAt:new Date().toISOString(),startedAt:null,finishedAt:null,error:null,progress:null,resultSha256:null,
        verification:{status:'PENDING',resultSha256:null,checkedAt:null,error:null},
        evidenceClass:'LOCAL_SIMULATION',purpose:'DIAGNOSTIC_SMOKE',reportUrl:null}
      this.command(actor,'START',key,digest,view.runId,reason)
      this.db.prepare('INSERT INTO runs(id,actor_id,review_id,active,state) VALUES(?,?,?,?,?)').run(view.runId,actor,reviewId,1,JSON.stringify(view))
      return view
    })
  }
  run(id:string):ResearchRunView{
    const row=this.db.prepare('SELECT state FROM runs WHERE id=?').get(id)
    if(!row)throw new AuthError(404,'RESEARCH_RUN_NOT_FOUND')
    return researchRunView.parse(JSON.parse(String(row.state)))
  }
  list(actor:string,all=false):ResearchRunView[]{
    return this.db.prepare('SELECT state FROM runs WHERE actor_id=? OR ?=1 ORDER BY rowid DESC LIMIT 100').all(actor,all?1:0).map(row=>researchRunView.parse(JSON.parse(String(row.state))))
  }
  activeRun():ResearchRunView|null{const row=this.db.prepare('SELECT id FROM runs WHERE active=1 LIMIT 1').get();return row?this.run(String(row.id)):null}
  stopped(id:string){return this.db.prepare('SELECT stop_requested FROM runs WHERE id=?').get(id)?.stop_requested===1}
  updateRun(view:ResearchRunView,report?:ResearchReport){
    transaction(this.db,()=>{
      if(this.stopped(view.runId)&&active(view))view={...view,lifecycle:'STOPPING'}
      researchRunView.parse(view)
      if(report)researchReport.parse(report)
      const update=report===undefined
        ?this.db.prepare('UPDATE runs SET state=?,active=? WHERE id=?').run(JSON.stringify(view),active(view)?1:0,view.runId)
        :this.db.prepare('UPDATE runs SET state=?,active=?,report=? WHERE id=?').run(JSON.stringify(view),active(view)?1:0,JSON.stringify(report),view.runId)
      if(update.changes!==1)throw Error('RESEARCH_RUN_LOST')
    })
  }
  stop(id:string,actor:string,key:string,digest:string,reason:string):ResearchRunView{
    return transaction(this.db,()=>{
      const old=this.previous(actor,'STOP',key,digest)
      if(old)return this.run(old)
      const view=this.run(id)
      this.command(actor,'STOP',key,digest,id,reason)
      if(active(view)){
        view.lifecycle='STOPPING'
        this.db.prepare('UPDATE runs SET stop_requested=1,state=? WHERE id=?').run(JSON.stringify(view),id)
      }
      return view
    })
  }
  report(id:string):ResearchReport{
    const row=this.db.prepare('SELECT report FROM runs WHERE id=?').get(id)
    if(!row?.report)throw new AuthError(409,'RESEARCH_REPORT_NOT_READY')
    return researchReport.parse(JSON.parse(String(row.report)))
  }
  close(){this.db.close()}
}
