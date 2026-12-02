import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { transaction } from '@blobbus/db/sqlite'
import { NetworkBenchmarkError, type NetworkEventObservation, type NetworkPreflight, type NetworkReceipt, type NetworkRunView, type NetworkWorkload } from './benchmark-network-config.js'
import type { NetworkBaseline, NetworkInspection } from './benchmark-network-adapter.js'
import type { ComparisonIncrementalSample, ComparisonObservationCheckpoint, ComparisonPreparedEvent } from './benchmark-network-comparison-adapter.js'

type ResearchWorkload = Omit<NetworkWorkload, 'events'> & { research: { scenario: string }; events: (NetworkWorkload['events'][number] & { injection?: string | undefined })[] }
export interface ComparisonReview {
  view: NetworkPreflight
  fingerprint: string
  actorId: string
  configDigest: string
  workloadSha: string
  metadata: Omit<ResearchWorkload, 'events'>
  inspection: NetworkInspection
  prepared: number
  checked: number
  startChecked: number
  upperWei: string
  transports: ('BLOB' | 'CALLDATA')[]
}
export interface ComparisonLease { owner: string; generation: number }
export interface ComparisonRun {
  view: NetworkRunView
  configDigest: string
  reviewId: string
  baseline: NetworkBaseline
  initial: { genesisHash: string; headHash: string; headNumber: string; nonce: string }
  admissionDeadline: number
  observationDeadline: number
  checkpoint: ComparisonObservationCheckpoint | null
  lastSampleAt: number | null
  scanCaughtUp: boolean
  finalityAvailable: boolean
  finalSweepObserved: number
  senderFinalizedDeltaWei: string
  pendingNonce: string
  latestNonce: string
}
export interface ComparisonRequest {
  ordinal: number
  eventId: string
  plannedAtMs: number
  admission: 'PENDING' | 'UNKNOWN' | 'ACCEPTED' | 'REJECTED'
  attempts: number
  offeredAt: string | null
  acceptedAt: string | null
  errorCode: string | null
  nextAttemptAt: number
  lastResult: 'ACCEPTED' | 'DUPLICATE' | null
  failureCounts: Record<string, number>
  envelope: NetworkWorkload['events'][number]['envelope']
}
type Row = Record<string, unknown>
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T
const json = (value: unknown) => JSON.stringify(value)
function fail(code: string): never { throw new NetworkBenchmarkError(409, code) }
const money = (value: string) => { if (!/^(0|[1-9][0-9]{0,77})$/.test(value)) fail('NETWORK_OBSERVATION_INVALID'); return BigInt(value) }
const blockKey = (value: string) => { money(value); return value.padStart(78, '0') }
const schema = `
CREATE TABLE metadata(version INTEGER PRIMARY KEY CHECK(version=1), digest TEXT NOT NULL) STRICT;
CREATE TABLE workloads(sha TEXT PRIMARY KEY, metadata TEXT NOT NULL, count INTEGER NOT NULL) STRICT;
CREATE TABLE inputs(workload_sha TEXT NOT NULL REFERENCES workloads(sha), ordinal INTEGER NOT NULL,
 planned_ms INTEGER NOT NULL, envelope TEXT NOT NULL, injection TEXT, PRIMARY KEY(workload_sha,ordinal)) STRICT;
CREATE TABLE reviews(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
 state TEXT NOT NULL, prepared INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
 start_checked INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 generation INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX review_fingerprint ON reviews(actor_id,fingerprint);
CREATE TABLE prepared(review_id TEXT NOT NULL REFERENCES reviews(id), ordinal INTEGER NOT NULL,
 event_id TEXT NOT NULL, preparation TEXT NOT NULL, PRIMARY KEY(review_id,ordinal)) STRICT;
CREATE INDEX prepared_identity ON prepared(review_id,event_id);
CREATE INDEX prepared_valid_identity ON prepared(review_id,event_id) WHERE json_extract(preparation,'$.valid')=1;
CREATE TABLE review_lanes(review_id TEXT NOT NULL REFERENCES reviews(id), lane_id TEXT NOT NULL,
 sequence TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(review_id,lane_id)) STRICT;
CREATE TABLE runs(id TEXT PRIMARY KEY, review_id TEXT NOT NULL UNIQUE REFERENCES reviews(id),
 config_id TEXT NOT NULL, workload_sha TEXT NOT NULL, actor_id TEXT NOT NULL, state TEXT NOT NULL,
 active INTEGER NOT NULL DEFAULT 1 CHECK(active IN(0,1)), lease_owner TEXT,
 lease_until INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0,
 UNIQUE(config_id,workload_sha)) STRICT;
CREATE UNIQUE INDEX comparison_active_environment ON runs(config_id) WHERE active=1;
CREATE TABLE checkpoints(run_id TEXT PRIMARY KEY REFERENCES runs(id), checkpoint TEXT NOT NULL) STRICT;
CREATE TABLE requests(run_id TEXT NOT NULL REFERENCES runs(id), ordinal INTEGER NOT NULL,
 event_id TEXT NOT NULL, due_at INTEGER NOT NULL, admission TEXT NOT NULL DEFAULT 'PENDING',
 attempts INTEGER NOT NULL DEFAULT 0, offered_at TEXT, accepted_at TEXT, error_code TEXT,
 next_attempt_at INTEGER NOT NULL DEFAULT 0, last_result TEXT, failure_counts TEXT NOT NULL DEFAULT '{}',
 PRIMARY KEY(run_id,ordinal)) STRICT;
CREATE INDEX comparison_first_due ON requests(run_id,due_at,ordinal) WHERE attempts=0 AND admission='PENDING';
CREATE INDEX comparison_retry_due ON requests(run_id,next_attempt_at,ordinal) WHERE attempts>0 AND admission IN('PENDING','UNKNOWN');
CREATE INDEX comparison_unknown ON requests(run_id,ordinal) WHERE admission='UNKNOWN';
CREATE TABLE logical_events(run_id TEXT NOT NULL REFERENCES runs(id), event_id TEXT NOT NULL,
 first_ordinal INTEGER NOT NULL, offered_count INTEGER NOT NULL DEFAULT 0, accepted_count INTEGER NOT NULL DEFAULT 0,
 observation TEXT, observed_at INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0,
 final_swept INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run_id,event_id)) STRICT;
CREATE INDEX comparison_observation_page ON logical_events(run_id,observed_at,first_ordinal) WHERE offered_count>0 AND complete=0;
CREATE TABLE event_transactions(run_id TEXT NOT NULL, event_id TEXT NOT NULL, tx_hash TEXT NOT NULL,
 PRIMARY KEY(run_id,event_id,tx_hash), FOREIGN KEY(run_id,event_id) REFERENCES logical_events(run_id,event_id)) STRICT;
CREATE INDEX comparison_transaction_events ON event_transactions(run_id,tx_hash,event_id);
CREATE TABLE attempts(run_id TEXT NOT NULL, ordinal INTEGER NOT NULL, attempt INTEGER NOT NULL,
 started_at TEXT NOT NULL, finished_at TEXT, outcome TEXT NOT NULL DEFAULT 'UNKNOWN', error_code TEXT,
 PRIMARY KEY(run_id,ordinal,attempt), FOREIGN KEY(run_id,ordinal) REFERENCES requests(run_id,ordinal)) STRICT;
CREATE TABLE receipts(run_id TEXT NOT NULL REFERENCES runs(id), tx_hash TEXT NOT NULL, block_hash TEXT NOT NULL,
 block_sort TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT NOT NULL,
 PRIMARY KEY(run_id,tx_hash,block_hash)) STRICT;
CREATE INDEX comparison_receipt_state ON receipts(run_id,state,block_sort);
CREATE TABLE commands(actor_id TEXT NOT NULL, action TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
 review_id TEXT NOT NULL REFERENCES reviews(id), run_id TEXT REFERENCES runs(id), PRIMARY KEY(actor_id,action,key)) STRICT;
CREATE TABLE results(run_id TEXT PRIMARY KEY REFERENCES runs(id), digest TEXT NOT NULL, result TEXT NOT NULL) STRICT;
`
const schemaDigest = createHash('sha256').update(schema).digest('hex')
const applicationId = 0x42424331

// Separate from the small interactive journal. Immutable envelopes are inserted
// once; an admission changes one request, one logical identity, and small counters.
// Credentials/session strings never enter this schema. Durable UNKNOWN precedes
// every external submit, and every mutation is fenced by the current lease.
export class ComparisonJournal {
  readonly db: DatabaseSync
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) fail('NETWORK_STORAGE_UNAVAILABLE')
    if (existsSync(join(directory, 'network-benchmarks.sqlite'))) fail('NETWORK_LEGACY_JOURNAL_REQUIRES_EXPLICIT_MIGRATION')
    const path = join(directory, 'network-comparison.sqlite')
    try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)) }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST')) throw e }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const file = fstatSync(fd)
      if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077)) fail('NETWORK_STORAGE_UNAVAILABLE')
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
          this.db.prepare('INSERT INTO metadata VALUES(1,?)').run(schemaDigest)
          this.db.exec('PRAGMA application_id=' + applicationId + '; PRAGMA user_version=1;')
        } else if (version !== 1 || app !== applicationId || this.db.prepare('SELECT digest FROM metadata WHERE version=1').get()?.digest !== schemaDigest) throw Error('Unsupported comparison journal')
      })
    } catch (e) { this.db.close(); throw e }
  }
  private lease(table: 'runs' | 'reviews', id: string, owner: string, now: number): ComparisonLease | null {
    const row = this.db.prepare(`UPDATE ${table} SET lease_owner=?,lease_until=?,generation=generation+1
      WHERE id=? AND (lease_owner IS NULL OR lease_until<?) RETURNING generation`).get(owner, now + 60000, id, now)
    return row ? { owner, generation: Number(row.generation) } : null
  }
  private fence(table: 'runs' | 'reviews', id: string, lease: ComparisonLease, now: number) {
    if (!this.db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND lease_owner=? AND generation=? AND lease_until>=?`)
      .get(id, lease.owner, lease.generation, now)) fail('NETWORK_RUN_LEASE_LOST')
  }
  claimReview(id: string, owner: string, now: number) { return this.lease('reviews', id, owner, now) }
  claim(id: string, owner: string, now: number) { return this.lease('runs', id, owner, now) }
  heartbeat(id: string, lease: ComparisonLease, now: number, review = false) {
    return this.db.prepare(`UPDATE ${review ? 'reviews' : 'runs'} SET lease_until=? WHERE id=? AND lease_owner=? AND generation=? AND lease_until>=?`)
      .run(now + 60000, id, lease.owner, lease.generation, now).changes === 1
  }
  release(id: string, lease: ComparisonLease, review = false) {
    this.db.prepare(`UPDATE ${review ? 'reviews' : 'runs'} SET lease_owner=NULL,lease_until=0 WHERE id=? AND lease_owner=? AND generation=?`)
      .run(id, lease.owner, lease.generation)
  }
  review(id: string, actorId: string): ComparisonReview | null {
    const row = this.db.prepare('SELECT state,prepared,checked,start_checked FROM reviews WHERE id=? AND actor_id=?').get(id, actorId)
    if (!row) return null
    return { ...parse<ComparisonReview>(row.state), prepared: Number(row.prepared), checked: Number(row.checked), startChecked: Number(row.start_checked) }
  }
  latestReview(actorId: string, fingerprint: string) {
    const row = this.db.prepare('SELECT id FROM reviews WHERE actor_id=? AND fingerprint=? ORDER BY rowid DESC LIMIT 1').get(actorId, fingerprint)
    return row ? this.review(String(row.id), actorId) : null
  }
  createReview(review: ComparisonReview, workload: ResearchWorkload) {
    transaction(this.db, () => {
      const old = this.db.prepare('SELECT count,metadata FROM workloads WHERE sha=?').get(review.workloadSha)
      if (old && (old.count !== workload.events.length || old.metadata !== json(review.metadata))) fail('NETWORK_WORKLOAD_CHANGED')
      if (!old) {
        this.db.prepare('INSERT INTO workloads VALUES(?,?,?)').run(review.workloadSha, json(review.metadata), workload.events.length)
        const insert = this.db.prepare('INSERT INTO inputs VALUES(?,?,?,?,?)')
        workload.events.forEach((event, ordinal) => insert.run(review.workloadSha, ordinal, event.offerAtMs, json(event.envelope), event.injection ?? null))
      }
      this.db.prepare('INSERT INTO reviews(id,actor_id,fingerprint,state) VALUES(?,?,?,?)').run(review.view.reviewId, review.actorId, review.fingerprint, json(review))
    })
  }
  input(workloadSha: string, ordinal: number) {
    const row = this.db.prepare('SELECT planned_ms,envelope,injection FROM inputs WHERE workload_sha=? AND ordinal=?').get(workloadSha, ordinal)
    if (!row) fail('NETWORK_INPUT_MISSING')
    return { plannedAtMs: Number(row.planned_ms), envelope: parse<ComparisonRequest['envelope']>(row.envelope), injection: row.injection === null ? null : String(row.injection) }
  }
  preparation(reviewId: string, ordinal: number) {
    const row = this.db.prepare('SELECT preparation FROM prepared WHERE review_id=? AND ordinal=?').get(reviewId, ordinal)
    if (!row) fail('NETWORK_PREPARATION_MISSING')
    return parse<ComparisonPreparedEvent>(row.preparation)
  }
  prepare(review: ComparisonReview, ordinal: number, prepared: ComparisonPreparedEvent, lease: ComparisonLease, now: number) {
    transaction(this.db, () => {
      const id = review.view.reviewId
      this.fence('reviews', id, lease, now)
      if (this.db.prepare('SELECT prepared FROM reviews WHERE id=?').get(id)?.prepared !== ordinal) fail('NETWORK_PREFLIGHT_CURSOR_CONFLICT')
      const input = this.input(review.workloadSha, ordinal)
      if (input.envelope.expectedEventId !== undefined && prepared.eventId !== input.envelope.expectedEventId || prepared.sequence !== input.envelope.sequence || prepared.previousEventId !== input.envelope.previousEventId) fail('NETWORK_WORKLOAD_INVALID')
      const adversarial = /^W6-duplicates-(1|10)$/.test(review.metadata.research.scenario)
      if (!prepared.valid && (!adversarial || input.injection !== 'INVALID_SIGNATURE' || prepared.reason !== 'INVALID_SIGNATURE' || prepared.authenticAuthorized)) fail('NETWORK_WORKLOAD_INVALID')
      const seen = !!this.db.prepare('SELECT 1 FROM prepared WHERE review_id=? AND event_id=? LIMIT 1').get(id, prepared.eventId)
      if (!adversarial) {
        if (!prepared.valid || !prepared.laneId || seen) fail('NETWORK_WORKLOAD_INVALID')
        const last = this.db.prepare('SELECT sequence,event_id FROM review_lanes WHERE review_id=? AND lane_id=?').get(id, prepared.laneId)
        if (BigInt(prepared.sequence) !== BigInt(String(last?.sequence ?? '0')) + 1n || prepared.previousEventId !== (last?.event_id ?? '0x' + '0'.repeat(64))) fail('NETWORK_WORKLOAD_INVALID')
        this.db.prepare('INSERT INTO review_lanes VALUES(?,?,?,?) ON CONFLICT(review_id,lane_id) DO UPDATE SET sequence=excluded.sequence,event_id=excluded.event_id')
          .run(id, prepared.laneId, prepared.sequence, prepared.eventId)
      }
      // Invalid-signature requests do not consume an estimate; the first valid
      // identity does, even if an invalid signature for that digest was seen.
      const validSeen = prepared.valid && seen && !!this.db.prepare("SELECT 1 FROM prepared WHERE review_id=? AND event_id=? AND json_extract(preparation,'$.valid')=1 LIMIT 1").get(id, prepared.eventId)
      if (prepared.valid && !validSeen) review.upperWei = String(money(review.upperWei) + money(prepared.upperEstimateWei))
      review.transports = [...new Set([...review.transports, ...prepared.possibleTransports])].sort()
      review.prepared = ordinal + 1
      this.db.prepare('INSERT INTO prepared VALUES(?,?,?,?)').run(id, ordinal, prepared.eventId, json(prepared))
      this.db.prepare('UPDATE reviews SET state=?,prepared=? WHERE id=?').run(json(review), review.prepared, id)
    })
  }
  checked(review: ComparisonReview, ordinal: number, lease: ComparisonLease, now: number, start = false) {
    transaction(this.db, () => {
      const id = review.view.reviewId, column = start ? 'start_checked' : 'checked'
      this.fence('reviews', id, lease, now)
      if (this.db.prepare(`UPDATE reviews SET ${column}=? WHERE id=? AND ${column}=?`).run(ordinal + 1, id, ordinal).changes !== 1) fail('NETWORK_PREFLIGHT_CURSOR_CONFLICT')
      if (start) review.startChecked = ordinal + 1
      else review.checked = ordinal + 1
    })
  }
  saveReview(review: ComparisonReview, lease: ComparisonLease, now: number) {
    transaction(this.db, () => {
      this.fence('reviews', review.view.reviewId, lease, now)
      this.db.prepare('UPDATE reviews SET state=? WHERE id=?').run(json(review), review.view.reviewId)
    })
  }
  command(actor: string, action: string, key: string, digest: string): string | null {
    const row = this.db.prepare('SELECT digest,run_id FROM commands WHERE actor_id=? AND action=? AND key=?').get(actor, action, key)
    if (!row) return null
    if (row.digest !== digest) fail('IDEMPOTENCY_KEY_REUSED')
    return row.run_id === null ? null : String(row.run_id)
  }
  beginStart(actor: string, key: string, digest: string, reviewId: string) {
    transaction(this.db, () => {
      this.command(actor, 'START', key, digest)
      const prior = this.db.prepare("SELECT digest FROM commands WHERE review_id=? AND action='START' LIMIT 1").get(reviewId)
      if (prior && prior.digest !== digest) fail('IDEMPOTENCY_KEY_REUSED')
      this.db.prepare("INSERT OR IGNORE INTO commands VALUES(?,'START',?,?,?,NULL)").run(actor, key, digest, reviewId)
    })
  }
  startPending(actor: string, digest: string, reviewId: string) {
    return !!this.db.prepare("SELECT 1 FROM commands WHERE actor_id=? AND action='START' AND digest=? AND review_id=? LIMIT 1").get(actor, digest, reviewId)
  }
  resumeCommand(runId: string, actor: string, key: string, digest: string) {
    return transaction(this.db, () => {
      if (this.command(actor, 'RESUME', key, digest)) return false
      const run = this.read(runId)
      this.db.prepare("INSERT INTO commands VALUES(?,'RESUME',?,?,?,?)").run(actor, key, digest, run.reviewId, runId)
      return true
    })
  }
  create(run: ComparisonRun, actor: string, key: string, digest: string, lease: ComparisonLease, now: number) {
    return transaction(this.db, () => {
      const replay = this.command(actor, 'START', key, digest)
      if (replay) return replay
      this.fence('reviews', run.reviewId, lease, now)
      if (this.db.prepare('SELECT 1 FROM runs WHERE config_id=? AND workload_sha=?').get(run.view.selection.configId, run.view.workloadSha256)) fail('NETWORK_WORKLOAD_ALREADY_USED')
      if (this.db.prepare('SELECT 1 FROM runs WHERE config_id=? AND active=1').get(run.view.selection.configId)) fail('NETWORK_ENVIRONMENT_BUSY')
      this.db.prepare('INSERT INTO runs(id,review_id,config_id,workload_sha,actor_id,state) VALUES(?,?,?,?,?,?)')
        .run(run.view.runId, run.reviewId, run.view.selection.configId, run.view.workloadSha256, actor, json(run))
      this.db.prepare(`INSERT INTO requests(run_id,ordinal,event_id,due_at)
        SELECT ?,p.ordinal,p.event_id,?+i.planned_ms FROM prepared p JOIN inputs i ON i.workload_sha=? AND i.ordinal=p.ordinal
        WHERE p.review_id=? ORDER BY p.ordinal`).run(run.view.runId, Date.parse(run.view.createdAt), run.view.workloadSha256, run.reviewId)
      this.db.prepare('INSERT INTO logical_events(run_id,event_id,first_ordinal) SELECT run_id,event_id,min(ordinal) FROM requests WHERE run_id=? GROUP BY run_id,event_id').run(run.view.runId)
      run.view.progress.uniquePlanned = Number(this.db.prepare('SELECT count(*) AS n FROM logical_events WHERE run_id=?').get(run.view.runId)!.n)
      run.view.progress.censored = run.view.progress.uniquePlanned
      this.db.prepare('UPDATE runs SET state=? WHERE id=?').run(json(run), run.view.runId)
      this.db.prepare("UPDATE commands SET run_id=? WHERE review_id=? AND action='START' AND digest=?").run(run.view.runId, run.reviewId, digest)
      return run.view.runId
    })
  }
  read(id: string, includeCheckpoint = false): ComparisonRun {
    const row = this.db.prepare('SELECT state FROM runs WHERE id=?').get(id)
    if (!row) throw new NetworkBenchmarkError(404, 'NETWORK_RUN_NOT_FOUND')
    const run = parse<ComparisonRun>(row.state)
    if (includeCheckpoint) {
      const checkpoint = this.db.prepare('SELECT checkpoint FROM checkpoints WHERE run_id=?').get(id)
      run.checkpoint = checkpoint ? parse<ComparisonObservationCheckpoint>(checkpoint.checkpoint) : null
    }
    return run
  }
  list() { return this.db.prepare('SELECT state FROM runs ORDER BY rowid DESC LIMIT 100').all().map(row => parse<ComparisonRun>(row.state)) }
  private write(run: ComparisonRun) {
    const active = !['COMPLETED', 'FAILED', 'STOPPED'].includes(run.view.lifecycle) || run.view.completeness === 'UNRESOLVED'
    this.db.prepare('UPDATE runs SET state=?,active=? WHERE id=?').run(json({ ...run, checkpoint: null }), active ? 1 : 0, run.view.runId)
  }
  save(run: ComparisonRun, lease: ComparisonLease, now: number) {
    transaction(this.db, () => { this.fence('runs', run.view.runId, lease, now); this.write(run) })
  }
  private request(runId: string, row: Row): ComparisonRequest {
    const run = this.read(runId), input = this.input(run.view.workloadSha256, Number(row.ordinal))
    return { ordinal: Number(row.ordinal), eventId: String(row.event_id), plannedAtMs: input.plannedAtMs, envelope: input.envelope,
      admission: row.admission as ComparisonRequest['admission'], attempts: Number(row.attempts), offeredAt: row.offered_at === null ? null : String(row.offered_at),
      acceptedAt: row.accepted_at === null ? null : String(row.accepted_at), errorCode: row.error_code === null ? null : String(row.error_code),
      nextAttemptAt: Number(row.next_attempt_at), lastResult: row.last_result as ComparisonRequest['lastResult'], failureCounts: parse<Record<string, number>>(row.failure_counts) }
  }
  nextDue(runId: string, now: number): ComparisonRequest | null {
    const first = this.db.prepare("SELECT * FROM requests WHERE run_id=? AND attempts=0 AND admission='PENDING' AND due_at<=? ORDER BY due_at,ordinal LIMIT 1").get(runId, now)
    const row = first ?? this.db.prepare("SELECT * FROM requests WHERE run_id=? AND attempts>0 AND admission IN('PENDING','UNKNOWN') AND next_attempt_at<=? ORDER BY next_attempt_at,ordinal LIMIT 1").get(runId, now)
    return row ? this.request(runId, row) : null
  }
  nextDueAt(runId: string) {
    const first = this.db.prepare("SELECT due_at FROM requests WHERE run_id=? AND attempts=0 AND admission='PENDING' ORDER BY due_at,ordinal LIMIT 1").get(runId)
    const retry = this.db.prepare("SELECT next_attempt_at FROM requests WHERE run_id=? AND attempts>0 AND admission IN('PENDING','UNKNOWN') ORDER BY next_attempt_at,ordinal LIMIT 1").get(runId)
    return Math.min(first ? Number(first.due_at) : Infinity, retry ? Number(retry.next_attempt_at) : Infinity)
  }
  beginAttempt(runId: string, request: ComparisonRequest, lease: ComparisonLease, now: number) {
    return transaction(this.db, () => {
      this.fence('runs', runId, lease, now)
      const run = this.read(runId), p = run.view.progress
      if (now >= run.admissionDeadline) fail('NETWORK_ADMISSION_WINDOW_CLOSED')
      const at = new Date(now).toISOString()
      if (this.db.prepare("UPDATE requests SET admission='UNKNOWN',attempts=attempts+1,offered_at=coalesce(offered_at,?),next_attempt_at=? WHERE run_id=? AND ordinal=? AND attempts=? AND admission IN('PENDING','UNKNOWN')")
        .run(at, now + 1000, runId, request.ordinal, request.attempts).changes !== 1) fail('NETWORK_REQUEST_CHANGED')
      if (request.admission !== 'UNKNOWN') p.unknownAdmissions++
      if (request.offeredAt === null) {
        p.offered++
        const logical = this.db.prepare('UPDATE logical_events SET offered_count=offered_count+1 WHERE run_id=? AND event_id=? RETURNING offered_count').get(runId, request.eventId)!
        if (logical.offered_count === 1) p.uniqueOffered = (p.uniqueOffered ?? 0) + 1
      }
      this.db.prepare('INSERT INTO attempts(run_id,ordinal,attempt,started_at) VALUES(?,?,?,?)').run(runId, request.ordinal, request.attempts + 1, at)
      this.write(run)
      return { ...request, attempts: request.attempts + 1, admission: 'UNKNOWN' as const, offeredAt: request.offeredAt ?? at, nextAttemptAt: now + 1000 }
    })
  }
  finishAttempt(runId: string, request: ComparisonRequest, result: { admission: ComparisonRequest['admission']; acceptedAt: string | null; errorCode: string | null; lastResult?: 'ACCEPTED' | 'DUPLICATE'; reconciled?: boolean }, lease: ComparisonLease, now: number) {
    transaction(this.db, () => {
      this.fence('runs', runId, lease, now)
      const run = this.read(runId), p = run.view.progress
      const failures = { ...request.failureCounts }
      if (result.errorCode) failures[result.errorCode] = (failures[result.errorCode] ?? 0) + 1
      if (this.db.prepare("UPDATE requests SET admission=?,accepted_at=?,error_code=?,last_result=coalesce(?,last_result),failure_counts=? WHERE run_id=? AND ordinal=? AND attempts=? AND admission='UNKNOWN'")
        .run(result.admission, result.acceptedAt, result.errorCode, result.lastResult ?? null, json(failures), runId, request.ordinal, request.attempts).changes !== 1) fail('NETWORK_REQUEST_CHANGED')
      if (result.admission !== 'UNKNOWN') p.unknownAdmissions--
      if (result.admission === 'ACCEPTED') {
        p.accepted++
        const logical = this.db.prepare('UPDATE logical_events SET accepted_count=accepted_count+1 WHERE run_id=? AND event_id=? RETURNING accepted_count').get(runId, request.eventId)!
        if (logical.accepted_count === 1) p.uniqueAccepted = (p.uniqueAccepted ?? 0) + 1
      }
      if (result.admission === 'REJECTED') p.rejected++
      this.db.prepare('UPDATE attempts SET finished_at=?,outcome=?,error_code=? WHERE run_id=? AND ordinal=? AND attempt=?')
        .run(new Date(now).toISOString(), result.reconciled ? 'ADMISSION_RECONCILED' : result.admission, result.errorCode, runId, request.ordinal, request.attempts)
      this.write(run)
    })
  }
  unknownPage(runId: string, after: number, limit = 32) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256) fail('NETWORK_OBSERVATION_PAGE_INVALID')
    return this.db.prepare("SELECT * FROM requests WHERE run_id=? AND admission='UNKNOWN' AND ordinal>? ORDER BY ordinal LIMIT ?").all(runId, after, limit).map(row => this.request(runId, row))
  }
  observationPage(runId: string, limit = 256) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256) fail('NETWORK_OBSERVATION_PAGE_INVALID')
    return this.db.prepare('SELECT event_id FROM logical_events WHERE run_id=? AND offered_count>0 AND complete=0 ORDER BY observed_at,first_ordinal LIMIT ?')
      .all(runId, limit).map(row => String(row.event_id))
  }
  private receipt(run: ComparisonRun, receipt: NetworkReceipt) {
    const id = run.view.runId
    const row = this.db.prepare('SELECT receipt FROM receipts WHERE run_id=? AND tx_hash=? AND block_hash=?').get(id, receipt.transactionHash, receipt.blockHash)
    const old = row ? parse<NetworkReceipt>(row.receipt) : null
    if (old?.state === 'FINALIZED' && json(old) !== json(receipt)) fail('NETWORK_FINALIZED_HISTORY_CONFLICT')
    const conflicting = this.db.prepare("SELECT 1 FROM receipts WHERE run_id=? AND tx_hash=? AND block_hash<>? AND state='FINALIZED' LIMIT 1").get(id, receipt.transactionHash, receipt.blockHash)
    if (conflicting) fail('NETWORK_FINALIZED_HISTORY_CONFLICT')
    if (receipt.state !== 'ORPHANED' && this.db.prepare("SELECT 1 FROM receipts WHERE run_id=? AND tx_hash=? AND block_hash<>? AND state<>'ORPHANED' LIMIT 1").get(id, receipt.transactionHash, receipt.blockHash)) fail('NETWORK_RPC_CONTRADICTION')
    if (money(receipt.actualWei) !== money(receipt.gasUsed) * money(receipt.effectiveGasPrice) + money(receipt.blobGasUsed) * money(receipt.blobGasPrice)) fail('NETWORK_OBSERVATION_INVALID')
    const p = run.view.progress
    for (const [value, direction] of [[old, -1n], [receipt, 1n]] as const) {
      if (!value || value.state === 'ORPHANED') continue
      const key = value.state === 'FINALIZED' ? 'finalizedWei' : 'provisionalWei'
      p[key] = String(BigInt(p[key]) + direction * money(value.actualWei))
      p.paidTransactions += Number(direction)
      if (!value.success) p.paidRevertedTransactions += Number(direction)
    }
    this.db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,tx_hash,block_hash) DO UPDATE SET state=excluded.state,receipt=excluded.receipt')
      .run(id, receipt.transactionHash, receipt.blockHash, blockKey(receipt.blockNumber), receipt.state, json(receipt))
  }
  private observation(run: ComparisonRun, value: NetworkEventObservation, now: number, reset = false) {
    const id = run.view.runId, p = run.view.progress
    const row = this.db.prepare('SELECT observation,final_swept,offered_count FROM logical_events WHERE run_id=? AND event_id=?').get(id, value.eventId)
    if (!row || Number(row.offered_count) === 0) fail('NETWORK_OBSERVATION_INVALID')
    const old = row.observation === null ? null : parse<NetworkEventObservation>(row.observation)
    if (old?.finalized && old.verified && old.available && (!value.finalized || !value.verified || !value.available)) fail('NETWORK_FINALIZED_HISTORY_CONFLICT')
    for (const [item, sign] of [[old, -1], [value, 1]] as const) {
      if (!item) continue
      if (item.included) p.included += sign
      if (item.verified && item.available) p.verifiedAvailable += sign
      if (item.verified && item.available && item.finalized) p.finalized += sign
    }
    const complete = value.finalized && value.verified && value.available
    const swept = !reset && (now >= run.admissionDeadline || complete)
    run.finalSweepObserved += Number(swept) - Number(row.final_swept)
    this.db.prepare('UPDATE logical_events SET observation=?,observed_at=?,complete=?,final_swept=? WHERE run_id=? AND event_id=?')
      .run(json(value), reset ? 0 : now, Number(complete), Number(swept), id, value.eventId)
    this.db.prepare('DELETE FROM event_transactions WHERE run_id=? AND event_id=?').run(id, value.eventId)
    const insert = this.db.prepare('INSERT INTO event_transactions VALUES(?,?,?)')
    for (const hash of new Set(value.transactionHashes)) insert.run(id, value.eventId, hash)
  }
  applySample(runId: string, sample: ComparisonIncrementalSample, ids: string[], lease: ComparisonLease, now: number) {
    transaction(this.db, () => {
      this.fence('runs', runId, lease, now)
      const run = this.read(runId)
      if (now > run.observationDeadline || ids.length > 256 || sample.observations.length !== ids.length ||
          new Set(ids).size !== ids.length || sample.observations.some((o, index) => o.eventId !== ids[index])) fail('NETWORK_OBSERVATION_INVALID')
      if (sample.checkpoint.domainSha256 !== run.view.manifestDigest || sample.checkpoint.firstBlock !== run.baseline.firstBlock || sample.checkpoint.firstNonce !== run.baseline.firstNonce) fail('NETWORK_OBSERVATION_CURSOR_MISMATCH')
      if (sample.contamination) fail('NETWORK_PAYER_CONTAMINATED')
      if (sample.orphanedFromBlock !== null) {
        const lower = blockKey(sample.orphanedFromBlock)
        if (this.db.prepare("SELECT 1 FROM receipts WHERE run_id=? AND state='FINALIZED' AND block_sort>=? LIMIT 1").get(runId, lower)) fail('NETWORK_FINALIZED_HISTORY_CONFLICT')
        for (;;) {
          const rows = this.db.prepare("SELECT receipt FROM receipts WHERE run_id=? AND state='PROVISIONAL' AND block_sort>=? LIMIT 256").all(runId, lower)
          if (!rows.length) break
          for (const row of rows) {
            const receipt = parse<NetworkReceipt>(row.receipt)
            const events = this.db.prepare('SELECT e.observation FROM event_transactions t JOIN logical_events e ON e.run_id=t.run_id AND e.event_id=t.event_id WHERE t.run_id=? AND t.tx_hash=?').all(runId, receipt.transactionHash)
            for (const e of events) {
              const old = parse<NetworkEventObservation>(e.observation)
              const remaining = old.transactionHashes.filter(hash => hash !== receipt.transactionHash)
              if (old.finalized && old.verified && old.available) {
                // The orphaned receipt was provisional. A previously verified
                // finalized occurrence is therefore another member of this
                // event's independent proof, not the duplicate being removed.
                if (!remaining.length) fail('NETWORK_FINALIZED_HISTORY_CONFLICT')
                this.observation(run, { ...old, transactionHashes: remaining }, now)
              } else {
                this.observation(run, { ...old, included: false, available: false, finalized: false, transactionHashes: remaining }, now, true)
              }
            }
            this.receipt(run, { ...receipt, state: 'ORPHANED' })
          }
        }
      }
      for (const receipt of sample.receiptsDelta) this.receipt(run, receipt)
      if (sample.finalizedThrough) {
        const upper = blockKey(sample.finalizedThrough.number)
        for (;;) {
          const rows = this.db.prepare("SELECT receipt FROM receipts WHERE run_id=? AND state='PROVISIONAL' AND block_sort<=? LIMIT 256").all(runId, upper)
          if (!rows.length) break
          for (const row of rows) this.receipt(run, { ...parse<NetworkReceipt>(row.receipt), state: 'FINALIZED' })
        }
      }
      for (const value of sample.observations) this.observation(run, value, now)
      const p = run.view.progress
      p.upperReservedWei = sample.reservedWei
      if (money(p.finalizedWei) + money(p.provisionalWei) > money(run.baseline.ceilingWei) || money(sample.senderFinalizedDeltaWei) + money(sample.reservedWei) > money(run.baseline.ceilingWei)) fail('NETWORK_BUDGET_BOUND_BREACHED')
      run.checkpoint = sample.checkpoint
      this.db.prepare('INSERT INTO checkpoints VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET checkpoint=excluded.checkpoint').run(runId, json(sample.checkpoint))
      run.lastSampleAt = now; run.scanCaughtUp = sample.scanCaughtUp; run.finalityAvailable = sample.finalityAvailable
      run.senderFinalizedDeltaWei = sample.senderFinalizedDeltaWei; run.pendingNonce = sample.pendingNonce; run.latestNonce = sample.latestNonce
      this.refresh(run, now)
      run.view.errorCode = null
      this.write(run)
    })
  }
  refresh(run: ComparisonRun, now: number) {
    const p = run.view.progress
    p.elapsedMs = Math.max(0, Math.min(now, run.observationDeadline) - Date.parse(run.view.createdAt))
    p.censored = (p.uniquePlanned ?? p.planned) - p.finalized
    const unresolved = run.lastSampleAt === null || !run.scanCaughtUp || !run.finalityAvailable ||
      run.finalSweepObserved < (p.uniqueOffered ?? p.offered) || p.unknownAdmissions > 0 || (p.uniqueAccepted ?? p.accepted) > p.finalized ||
      p.provisionalWei !== '0' || p.upperReservedWei !== '0' || run.pendingNonce !== run.latestNonce || run.senderFinalizedDeltaWei !== p.finalizedWei
    run.view.completeness = unresolved ? 'UNRESOLVED' : p.censored === 0 ? 'COMPLETE' : 'CENSORED'
  }
  view(id: string, full: boolean) {
    const stored = this.db.prepare('SELECT result FROM results WHERE run_id=?').get(id)
    if (stored) return parse<NetworkRunView>(stored.result)
    const run = this.read(id), view = structuredClone(run.view)
    if (!full) return view
    view.receipts = this.db.prepare('SELECT receipt FROM receipts WHERE run_id=? ORDER BY block_sort,tx_hash,block_hash').all(id).map(row => parse<NetworkReceipt>(row.receipt))
    view.eventObservations = this.db.prepare('SELECT observation FROM logical_events WHERE run_id=? AND observation IS NOT NULL ORDER BY first_ordinal').all(id).map(row => parse<NetworkEventObservation>(row.observation))
    view.eventOutcomes = this.db.prepare(`SELECT r.*,i.planned_ms FROM requests r JOIN runs x ON x.id=r.run_id
      JOIN inputs i ON i.workload_sha=x.workload_sha AND i.ordinal=r.ordinal WHERE r.run_id=? ORDER BY r.ordinal`).all(id).map(row => ({
      eventId: String(row.event_id), plannedAtMs: Number(row.planned_ms), admission: row.admission as ComparisonRequest['admission'], attempts: Number(row.attempts),
      offeredAt: row.offered_at === null ? null : String(row.offered_at), acceptedAt: row.accepted_at === null ? null : String(row.accepted_at),
      errorCode: row.error_code === null ? null : String(row.error_code), nextAttemptAt: Number(row.next_attempt_at),
      ...(row.last_result === null ? {} : { lastResult: row.last_result as 'ACCEPTED' | 'DUPLICATE' }), failureCounts: parse<Record<string, number>>(row.failure_counts),
    }))
    return view
  }
  finish(run: ComparisonRun, lease: ComparisonLease, now: number) {
    transaction(this.db, () => {
      this.fence('runs', run.view.runId, lease, now)
      this.refresh(run, now)
      this.write(run)
      const view = this.view(run.view.runId, true)
      view.resultSha256 = createHash('sha256').update(json({ ...view, resultSha256: null, needsResume: false })).digest('hex')
      this.db.prepare('INSERT INTO results VALUES(?,?,?)').run(run.view.runId, view.resultSha256, json(view))
      run.view.resultSha256 = view.resultSha256
      this.write(run)
    })
  }
  close() { this.db.close() }
}
