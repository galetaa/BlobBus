import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { transaction } from '@blobbus/db/sqlite'
import { NetworkBenchmarkError, type NetworkPreflight, type NetworkRunView, type NetworkWorkload } from './benchmark-network-config.js'
import type { NetworkBaseline, NetworkInspection } from './benchmark-network-adapter.js'

export interface StoredReview {
  view: NetworkPreflight
  actorId: string
  configDigest: string
  workload: NetworkWorkload
  eventIds: string[]
  inspection: NetworkInspection
}
export interface StoredEvent {
  nextAttemptAt?: number
  lastResult?: 'ACCEPTED' | 'DUPLICATE'
  failureCounts?: Record<string, number>
  eventId: string
  admission: 'PENDING' | 'UNKNOWN' | 'ACCEPTED' | 'REJECTED'
  attempts: number
  offeredAt: string | null
  acceptedAt: string | null
  errorCode: string | null
}
export interface StoredRun {
  view: NetworkRunView
  configDigest: string
  workload: NetworkWorkload
  baseline: NetworkBaseline
  events: StoredEvent[]
  admissionDeadline: number
  observationDeadline: number
}
const schema = `
CREATE TABLE metadata(version INTEGER PRIMARY KEY CHECK(version=1), digest TEXT NOT NULL) STRICT;
CREATE TABLE reviews(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, state TEXT NOT NULL) STRICT;
CREATE TABLE runs(id TEXT PRIMARY KEY, config_id TEXT NOT NULL, workload_sha TEXT NOT NULL,
 actor_id TEXT NOT NULL, state TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
 stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0,1)),
 lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 UNIQUE(config_id,workload_sha)) STRICT;
CREATE UNIQUE INDEX one_active_environment ON runs(config_id) WHERE active=1;
CREATE TABLE commands(actor_id TEXT NOT NULL, action TEXT NOT NULL, key TEXT NOT NULL,
 digest TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), PRIMARY KEY(actor_id,action,key)) STRICT;
CREATE TABLE results(run_id TEXT NOT NULL REFERENCES runs(id), digest TEXT NOT NULL,
 recorded_at TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(run_id,digest)) STRICT;
`
const digest = createHash('sha256').update(schema).digest('hex')
const applicationId = 0x42424e31
const conflict = (code: string): never => { throw new NetworkBenchmarkError(409, code) }

export class NetworkJournal {
  readonly db: DatabaseSync
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new NetworkBenchmarkError(503, 'NETWORK_STORAGE_UNAVAILABLE')
    const path = join(directory, 'network-benchmarks.sqlite')
    try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)) }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST')) throw e }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const file = fstatSync(fd)
      if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077)) throw new NetworkBenchmarkError(503, 'NETWORK_STORAGE_UNAVAILABLE')
    } finally { closeSync(fd) }
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;')
      if (this.db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw Error('WAL unavailable')
      transaction(this.db, () => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version
        const app = this.db.prepare('PRAGMA application_id').get()?.application_id
        if (version === 0 && app === 0 && !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) {
          this.db.exec(schema)
          this.db.prepare('INSERT INTO metadata VALUES(1,?)').run(digest)
          this.db.exec('PRAGMA application_id=' + applicationId + '; PRAGMA user_version=1;')
        } else if (version !== 1 || app !== applicationId || this.db.prepare('SELECT digest FROM metadata WHERE version=1').get()?.digest !== digest) throw Error('Unsupported network journal')
      })
    } catch (e) { this.db.close(); throw e }
  }
  saveReview(r: StoredReview) { this.db.prepare('INSERT INTO reviews VALUES(?,?,?)').run(r.view.reviewId, r.actorId, JSON.stringify(r)) }
  review(id: string, actor: string): StoredReview | null {
    const r = this.db.prepare('SELECT state FROM reviews WHERE id=? AND actor_id=?').get(id, actor)
    return r ? JSON.parse(String(r.state)) as StoredReview : null
  }
  command(actor: string, action: string, key: string, digest: string) {
    const r = this.db.prepare('SELECT digest,run_id FROM commands WHERE actor_id=? AND action=? AND key=?').get(actor, action, key)
    if (!r) return null
    if (r.digest !== digest) conflict('IDEMPOTENCY_KEY_REUSED')
    return String(r.run_id)
  }
  create(r: StoredRun, actor: string, key: string, digest: string) {
    return transaction(this.db, () => {
      const old = this.command(actor, 'START', key, digest)
      if (old) return old
      if (this.db.prepare('SELECT 1 FROM runs WHERE config_id=? AND workload_sha=?').get(r.view.selection.configId, r.view.workloadSha256)) conflict('NETWORK_WORKLOAD_ALREADY_USED')
      if (this.db.prepare('SELECT 1 FROM runs WHERE config_id=? AND active=1').get(r.view.selection.configId)) conflict('NETWORK_ENVIRONMENT_BUSY')
      this.db.prepare('INSERT INTO runs(id,config_id,workload_sha,actor_id,state) VALUES(?,?,?,?,?)').run(r.view.runId, r.view.selection.configId, r.view.workloadSha256, actor, JSON.stringify(r))
      this.db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)').run(actor, 'START', key, digest, r.view.runId)
      return r.view.runId
    })
  }
  read(id: string): StoredRun {
    const r = this.db.prepare('SELECT state FROM runs WHERE id=?').get(id)
    if (!r) throw new NetworkBenchmarkError(404, 'NETWORK_RUN_NOT_FOUND')
    return JSON.parse(String(r.state)) as StoredRun
  }
  list() { return this.db.prepare('SELECT state FROM runs ORDER BY rowid DESC LIMIT 100').all().map((r) => JSON.parse(String(r.state)) as StoredRun) }
  claim(id: string, owner: string) {
    const now = Date.now()
    return this.db.prepare('UPDATE runs SET lease_owner=?,lease_until=? WHERE id=? AND (lease_owner IS NULL OR lease_until<? OR lease_owner=?)').run(owner, now + 60000, id, now, owner).changes === 1
  }
  heartbeat(id: string, owner: string) { return this.db.prepare('UPDATE runs SET lease_until=? WHERE id=? AND lease_owner=?').run(Date.now() + 60000, id, owner).changes === 1 }
  write(r: StoredRun, owner: string) {
    const active = ['PREPARING', 'RUNNING', 'STOPPING'].includes(r.view.lifecycle) || r.view.completeness === 'UNRESOLVED'
    transaction(this.db, () => {
      if (this.db.prepare('UPDATE runs SET state=?,active=? WHERE id=? AND lease_owner=?').run(JSON.stringify(r), active ? 1 : 0, r.view.runId, owner).changes !== 1) conflict('NETWORK_RUN_LEASE_LOST')
      if (r.view.resultSha256 && r.view.finishedAt)
        this.db.prepare('INSERT OR IGNORE INTO results VALUES(?,?,?,?)').run(r.view.runId, r.view.resultSha256, r.view.finishedAt, JSON.stringify(r.view))
    })
  }
  history(id: string): NetworkRunView[] { return this.db.prepare('SELECT result FROM results WHERE run_id=? ORDER BY rowid').all(id).map((r) => JSON.parse(String(r.result)) as NetworkRunView) }
  release(id: string, owner: string) { this.db.prepare('UPDATE runs SET lease_owner=NULL,lease_until=0 WHERE id=? AND lease_owner=?').run(id, owner) }
  stopped(id: string) { return this.db.prepare('SELECT stop_requested FROM runs WHERE id=?').get(id)?.stop_requested === 1 }
  stop(id: string, actor: string, key: string, digest: string): boolean {
    return transaction(this.db, () => {
      if (this.command(actor, 'STOP', key, digest)) return false
      this.db.prepare('UPDATE runs SET stop_requested=1 WHERE id=?').run(id)
      this.db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)').run(actor, 'STOP', key, digest, id)
      return true
    })
  }
  resume(id: string, actor: string, key: string, digest: string): boolean {
    return transaction(this.db, () => {
      if (this.command(actor, 'RESUME', key, digest)) return false
      this.db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)').run(actor, 'RESUME', key, digest, id)
      return true
    })
  }
  close() { this.db.close() }
}
