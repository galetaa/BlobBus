# Main scheduler correctness and G6 diagnostics — 2026-11-30

## Scope and acceptance status

This evidence covers `REQ-SCH-004/005/011`, `REQ-SDK-005/006`, and the scheduler
part of `REQ-NFR-002` / BB-044/045/048/058. It does **not** claim a reference-host
G6 PASS. The connected host reports nine logical CPUs; effective cgroup CPU and
memory limits and SSD rotation status cannot be observed. PostgreSQL storage is
read from the connected server's `data_directory`, never inferred from `PGHOST`.
The final integrated run used a private `/tmp` cluster on **tmpfs**. Earlier runs
recorded ext4 on `/dev/vdb`; the different storage observations remain in their
own raw reports. Neither observation qualifies this host as the required SSD
reference machine.

The integrated 100,000 genuinely admitted signed-event / 600 complete
production-tick diagnostic completed with p95 **75.655 ms**, at most **523 actual
discovery rows**, and an unchanged **191-file** critical runtime fingerprint.
It includes the producer-page boundary correction, optional discovery metrics,
tracing, replacement controls and research-comparator prefix fixes. Runtime
SHA-256: `eebc018facab8316050302ff20de7c7c5ce99989273c5d2e57acc0d0556aa35d`.
It is a passing diagnostic of the measured elapsed-time and scan targets, not a
reference-host G6 PASS. The earlier **73.424 ms** result remains historical.
After both full measurements, an isolated logging-sink guard changed one runtime
file. The measured hash above remains attached to those measurements. The guard,
exact file delta and separate final-runtime smoke checks are documented below;
the measurements are not relabelled with the new runtime hash.
The metadata-only campaign and the 400-event smoke are different scopes and must
not be substituted for the full run or for reference-host qualification.

## Confirmed defects and changes

### Producer fairness through SQL discovery

The old global 128-lane rotation could show only producer A when A split its
backlog over 512 streams, hiding the equally backlogged producer B. This happened
before the pure producer-level DRR policy was called. The failing assertion is
retained in `discovery-fairness-before.log`: only one of two backlogged producers
was visible.

Discovery now takes a bounded rotating page of **producers**, using indexed seeks
past each producer rather than scanning every stream with `DISTINCT`. It combines
at most 128 normal producer heads with at most 128 indexed EDF heads. When a
record is selected, the immutable snapshot can reveal a contiguous successor and
one new normal lane of that same producer. New lanes do not create another DRR
quantum. This avoids penalizing producers whose backlog is distributed over
singleton lanes while retaining producer-level weights.

The additive `WeightedAdvance` input preserves the legacy generator input for
existing in-memory policies. It checks the successor prefix, producer identity,
and duplicate-lane disclosure. The journal records exactly after which selected
event a new lane was exposed; `replayWeighted` reproduces the selection without a
database or current clock. Persisted JSON with decimal-string counters is also
replayed in tests.

Normal-lane prefetch uses small pages. Prefetched but unused heads count toward
`candidatesRead`; space is reserved for all possible contiguous successors. The
1024-candidate and 256-initial-head bounds are checked independently of the
actual PostgreSQL scan counters. The new discovery-producer cursor is committed
with the same scheduler revision CAS in WAIT, empty progress, and atomic prepare.
WAIT still discards tentative quantum/service deltas.

An independent review then identified a producer-page boundary risk. A real
PostgreSQL comparison against a full 256-producer snapshot confirmed that moving
past a whole discovered page could change carried-credit service. The durable
cursor now names the next producer inclusively, and a committed selection resumes
its actual DRR turn. An explicit continuation barrier prevents the bounded page
from inventing a local DRR round before an undiscovered global producer is visited.
The barrier does not grant credit and still permits urgent EDF service. Legacy
full-snapshot callers retain their previous input and output semantics.

The final regression compares 48 consecutive bounded SQL selections with the
full-snapshot policy, including carried credits, 100:1 weights across the page
boundary, equal weights, 256-byte and 8192-byte payloads. The global oracle is
stopped at the same visit count when the bounded page is exhausted. This compares
the same service opportunity without requiring unbounded SQL discovery. These
metadata tests isolate selection and do not claim publication or paid costs.

### Delayed heads and cold query plans

An adversarial real PostgreSQL test found another issue: 4096 delayed heads in
front of two eligible producers caused **4577 actual metadata reads**. EXPLAIN
identified 4097 rows in the old global-minimum deadline query. Its EDF index did
not contain `not_before`, forcing delayed heads to be filtered after retrieval.

Migration `publisher/021_producer_discovery.sql` keeps the EDF ordering and adds
`not_before` as an index key. The same cases now read **481 rows**, with **480**
independently explained scan rows. Delayed urgent heads produce the same result;
an entirely delayed queue reads one scheduler-state row and has no eligible
minimum. The SQL counters remain actual heap/index transaction counters; they
were not replaced with the number of candidates returned to the application.
Their unit is tuples returned by the heap/index access method, with EXPLAIN also
counting executor-filtered and rechecked rows. Internal B-tree comparisons,
buffer pages and physical I/O have different units; these counters do not claim
a bound on those internal operations. The full-tick latency profile measures the
resulting elapsed work separately.

Cold EXPLAIN plans also exposed an avoidable full-lane aggregate in successor
deadline lookup. `MIN(deadline_at)` was replaced with its exact indexed equivalent
`ORDER BY deadline_at LIMIT 1`. Cold-connection tests cover 5000-event lanes and
check the producer service transcript against the unsplit case.

### Host provenance

`nfr-host.mjs` now obtains `SHOW data_directory` from the actual connected
disposable PostgreSQL instance and checks it against the harness's declared data
directory. `PGHOST=127.0.0.1` is never used as a filesystem path. Missing cgroup
controllers are recorded as `unobserved`; inaccessible block-device information
stays unknown. The reference-host predicate was not relaxed.

The full-tick harness records the start commit, dirty-tree status, and SHA-256
inventory of the critical compiled runtime, SQL migrations, package manifests,
and lockfile. Changes during the run are reported and fail the qualification
assertion after preserving the raw measurements. Unrelated benchmark CLI files
are excluded; imported comparator dependencies are followed explicitly.

## Verification already completed

| Check | Observed result | Evidence |
|---|---|---|
| Pure scheduler unit tests | 12/12 PASS, including 48 metamorphic stream-split cases up to 512 streams, invalid disclosure/prefix rejection, and a continuation barrier without a fabricated round | `scheduler-unit-verified.log` |
| Real PostgreSQL fairness and bounds | 8/8 PASS: split/unsplit equality, 1:1:1 and 7:2:1 weights, third producer, deep 5000-event lanes, 257-producer rotation, 4096 singleton/delayed/urgent/all-future heads, one CAS winner and fresh-worker restart, 48 global-boundary steps, actual metric counts and telemetry failure isolation | `fairness-and-metrics-verified.log` |
| Targeted lint | PASS | `lint-verified.log` |
| Existing admission/dispatch/recovery suite | 16/16 PASS, including actual signatures, reservation/refund, WAIT, nonce fencing, lost send, reorg, finalized costs, and restart | `admission-final.log` |
| Metadata-only 100,000-row / 600-tick campaign | 400/400 lanes covered; max 419 candidate reads; max 1724 actual discovery rows; p95 24.783 ms | `metadata-100000.json`, `metadata-100000.log` |
| Complete production 400-event / 40-tick smoke after fairness | p95 95.377 ms; max 1228 actual discovery rows; all persisted selections replayed exactly | `after-fairness-smoke.json`, `after-fairness-smoke.log` |
| Historical complete production 100,000-event / 600-tick diagnostic | p95 73.424 ms; max 523 actual discovery rows; max 159 candidate reads; all signed admissions and persisted selections verified; runtime unchanged; host is not the reference size | `full-100000-600.json`, `full-100000-600.log` |
| Integrated production 100,000-event / 600-tick diagnostic at the measured hash | p95 75.655 ms; max 523 actual discovery rows; max 159 candidate reads; Node heap at most 80.09 MiB and RSS 262.81 MiB; every persisted selection replayed; 191 runtime files unchanged; reference-host qualification remains blocked | `final-full-100000-600.json`, `final-full-100000-600.log` |
| Authenticated HTTP admission, 60-second warmup and full 600-second measurement | 61,440/61,440 measured new events accepted, 102.4/s, server p95 6.539 ms, zero rejected or unissued requests; all 67,584 warmup+measurement receipts match offered identities; measured runtime unchanged | `admission-full-600-current.json`, `admission-full-600-current.json.gz`, `admission-full-600-current.log` |
| Persistent urgency quotas, distinct floods and process recreation | PASS: two independent byte buckets, no duplicate charge, partial and capped refill, backward timestamp, normal service and service-class entitlement | `urgent-quota-verified.log` |
| Post-guard final-runtime functional smoke | PASS: 400 real admitted events and 4 complete dispatch decisions with exact replay; authenticated HTTP accepted all 704 warmup+measured events. Both runs retained the final runtime hash | `final-guard-full-tick-smoke.{json,log}`, `final-guard-admission-smoke.{json,log}`, `final-runtime-verification.json` |
| Independent observability review | 10/10 unit PASS and real PostgreSQL collector PASS | `observability-review-unit-final.log`, `observability-review-pg.log` |

The metadata campaign and 400-event smoke above preceded the final delayed-head
index/cold-plan refinement. Their scopes and intermediate code identity remain
visible in the raw files. The full run preceded the final producer-page barrier
and optional metrics hook. They are diagnostic observations, not an exact-source
substitute for the final integrated full-tick run. The baseline smoke p95 was
102.953 ms, but the fair-discovery change alters selected batches, so the two
numbers are not presented as an isolated causal speedup.

The final run admitted its entire fresh signed queue in **456.247 seconds** and
finished the test in **508.328 seconds**. PostgreSQL 17.12 had `fsync`,
`synchronous_commit` and `full_page_writes` enabled. The measurement includes
discovery, genuine envelope verification, transport pricing and the atomic
prepare/reservation transaction. Its RPC observations are fixed local fixtures;
unsigned reservations are cancelled outside each timed interval, and nothing is
broadcast. These conditions are visible in the raw report. tmpfs and enabled
database durability settings do not demonstrate persistence after host power
loss, paid-chain finality, or reference-disk latency.

An earlier prospective final seed was interrupted with parent authorization at
30,000 admissions when a research-comparator prefix defect was found. Its log
and reason are retained in `partial-seed-before-comparator-prefix-fix.*`; no tick
timings were collected. The final run above used a newly created database and
fresh admissions after that defect and its targeted regression were completed.

Earlier failed runs remain clearly named. `admission-intake-portability-before.log`
captures the pre-existing TCP restart-helper credential problem;
`admission-regressions.log` captures the subsequently fixed optional research
environment startup regression. Neither failure was hidden by weakening a test.

## Independent observability review

The review checked credential-file ownership/mode and symlink rejection,
header-only constant-time token checks, fixed metric labels and series budgets,
context-filtered runtime-role SQL, read-only transactions, SQL/lock timeouts,
first-successful-dispatch deduplication, and preservation of previous alerts on
unavailable observations.

Three concrete corrections were made and tested:

1. A successful RPC transport response containing malformed or mismatched fee
   history can no longer clear `FEE_STALE`. The observer requires the actual
   matching fee-history fields and preserves the caller's exact response/error.
2. Publisher archive corruption is matched against the worker's real
   `ARCHIVE_CORRUPT` error code, not an unproduced `CORRUPT` string.
3. A missing reader scan cursor is an unavailable observation, rather than a
   successful probe that could clear a previously observed finality alarm.

The metric vocabulary contains no URLs, signatures, raw transaction bytes,
payloads, account identifiers, or request-path labels. The PostgreSQL regression
uses separate contexts and actual runtime roles; it does not claim to exercise
external RPC or archive availability.

The production discovery callback is opt-in. Without a callback there are no
extra catalog, transaction-counter, or savepoint queries. When enabled, the
callback receives the actual connection's transaction heap/index reads and the
count of metadata candidates loaded, after the read-only snapshot commits. The
counter probe uses a savepoint so a telemetry SQL error cannot abort selection;
missing counters never become invented zero values. An independent observer
matched both weighted and FIFO counts, and an actual SQL division-by-zero probe
and a throwing metric sink left the decision unchanged.

### Post-measurement logging guard and exact runtime delta

An additional review found that a synchronously failing structured-log sink
could turn a successful `inSpan` operation into a rejected promise, or replace
the operation's own error. The negative regression in `logging-sink-before.log`
reproduces the successful-work failure. `safeLog` now catches only the sink
invocation after validating context and serializing the same allowlisted fields.
It does not retry an operation. Invalid logging context still fails explicitly.

The observability suite now passes **13/13** tests, including exact successful
return-object identity, exact original error identity and one observation per
operation when the sink throws. Evidence: `logging-sink-verified.log` and
`nfr-urgent-logging-lint.log`.

`runtime-delta-audit.json` compares every one of the 191 measured runtime files
with the final runtime. Only `packages/observability/dist/logging.js` differs.
The exact old compiled file is preserved as `measured-logging.js.txt`, and the
complete change is shown in `runtime-logging.diff`. The final runtime SHA-256 is
`a1a310f14b760b06b6489db0b3f0d510ddcc9387e687af3216b78a642fc98ee8`.

The static call-path audit records that the full dispatch harness calls
`dispatchTick` directly without a telemetry span. The HTTP admission harness
does not supply the optional telemetry argument to `publisherServer`, so it
does not install HTTP tracing and `childSpan` executes work directly. The changed
sink was therefore outside these measured paths. This is a stated call-path
analysis, not an invented dynamic tracing observation. Full-run measurements
retain their original hash; post-guard smoke checks are separate artifacts.
The final dispatch smoke deliberately uses only four cold ticks; its p95 was
130.182 ms and it does not apply or replace the full 600-tick latency criterion.
The final admission smoke used a two-second warmup and five-second measurement;
all 704 receipts were retained and the measured server p95 was 6.064 ms. These
functional smoke results are recorded without extrapolating a new full-run
performance claim for the changed hash.

## Full HTTP admission diagnostic

The existing T-NFR-001 harness now supports unavailable cgroup observation
without substituting zeros: CPU usage and sampled memory are `null` when the
controller files are not exposed. It reports `process.cpuUsage` separately with
its actual scope: the Node HTTP generator and publisher process, excluding
PostgreSQL. The reference-host gate is unchanged. The harness also captures and
compares the same critical runtime inventory used by the dispatch profile.

The full run prepared **67,584 distinct signed envelopes**, with 20 producers,
32 ordered lane clients and 1024-byte payloads. After 60 seconds of warmup, the
measurement lasted **600,000.044 ms** and accepted all **61,440** scheduled new
events: **102.4 accepted/s**, **6.539 ms server p95**, zero rejected requests and
zero unissued arrivals. Client delay p95 was 0.446 ms; the largest sampled client
backlog was one request. All 67,584 warmup and measured receipt identities have
the same digest as the offered identities. The compressed per-request rows and
resource samples have SHA-256
`b0c3943450ecb87fa651405fd9507195f66eb45b9bd8daf9d88a2a661095e0d3`.

The measured Node process used 185.593 CPU seconds and reached 484.70 MiB RSS.
Cgroup CPU/memory remained unavailable. PostgreSQL recorded its own WAL/I/O and
wait observations. These process measurements do not claim to cover total host
or database CPU. As with the scheduler run, tmpfs and the unqualified CPU/memory
scope make this a diagnostic, not reference-host acceptance.

## Urgent byte-quota persistence

`urgent-quota-verified.log` records an actual PostgreSQL test with valid signed
envelopes and repeated fresh OS processes. Sixteen concurrent submissions of
one envelope debit exactly once. Distinct floods then exhaust producer A's
two-event byte allowance while a global token remains, and exhaust the shared
three-event allowance while producer B still has credit. Recreating the process
does not reset either balance. A future high-water timestamp prevents accidental
refill on backward time movement; a persisted partial elapsed interval stays
insufficient; a long elapsed interval refills at most one configured burst.
Duplicate replay after the restart leaves balances and refill timestamps
unchanged. Normal traffic still admits with depleted urgency tokens, while a
producer lacking urgent entitlement cannot consume them. The test is included
automatically by the existing publisher integration-test glob.
An independent read-only review found no confirmed defect in this regression.
Its persisted timestamps are controlled test fixtures, not a claim that the
test waited through a day of real wall-clock refill.

## Reproduction

Use the repository's pinned Node/pnpm and a local PostgreSQL 17 installation.
The shared harness creates and removes a private SCRAM-authenticated loopback
cluster. Unix transport remains the default outside this constrained environment.

```sh
pnpm --filter @blobbus/publisher build
pnpm --filter @blobbus/scheduler test:unit
BB_TEST_PG_TRANSPORT=tcp bash packages/db/test/postgres.sh \
  ../../apps/publisher/test/discovery-fairness.test.mjs
BB_TEST_PG_TRANSPORT=tcp bash packages/db/test/postgres.sh \
  ../../apps/publisher/test/admission.test.mjs
BB_TEST_PG_TRANSPORT=tcp BB_NFR_FULL_DIAGNOSTIC=1 \
  BB_NFR_OUTPUT=/absolute/new/full-tick.json \
  bash packages/db/test/postgres.sh \
  ../../apps/publisher/test/full-tick-profile.mjs
```

The diagnostic option bypasses only the reference-host-size assertion. It still
requires 100,000 real admissions, 600 full production decisions, durable database
settings, scan bounds, unchanged runtime identity, and the 100 ms p95 target.
The raw report is written before performance assertions so an unsuccessful
measurement is retained. No reference-host result is fabricated.

## Private network comparison storage and execution

The follow-on work supports `REQ-BENCH-001/003/004/005/006/007` by removing two
implementation limits that prevented large registered network cohorts. It does
not itself qualify a paid local EL+CL series or a testnet experiment.

The private comparison driver now has a separate normalized SQLite journal and
worker. Immutable workload envelopes are inserted once. A submit commits one
request's `UNKNOWN` state and attempt history before the HTTP side effect, then
updates that request and constant-size aggregate counters. Logical identities
are counted separately from repeated requests. Indexed queues prioritize due
first offers over retries; a withheld predecessor cannot prevent its own later
release from being offered. Lease generations fence stale workers after a crash.

Preflight and start have explicit bounded long deadlines and durable per-input
cursors. A restarted preparation does not repeat completed signature/estimate
steps or completed absence checks. Start rechecks the live idle nonce, budget and
policy identity before atomically recording the original 1,920-second admission
deadline and 2,520-second observation deadline. Terminal resume never extends
the registered drain. The actual starting head/hash/nonce are stored with the
run, rather than inferred from an earlier preflight inspection.

The incremental adapter is implemented and reviewed in the research agent's
scope. The journal accepts pages of at most 256 independent reader observations,
canonical receipt deltas and a bounded observation checkpoint. Receipt state,
exact integer-wei aggregates and checkpoint advancement commit together. It
retains paid reverted transactions and orphaned history, and distinguishes an
orphaned provisional duplicate from another finalized occurrence of the same
logical event. A missing final sweep or an incomplete chain scan stays
`UNRESOLVED`. Full event and receipt arrays are assembled at terminal export;
live polling reads a small view.

The ordinary interactive runner retains its existing 256-input path. An old
interactive journal at a private comparison path is rejected explicitly instead
of silently starting a second run over the same workload.

`comparison-journal-verified.log` records **8/8 PASS** controlled-adapter and real
SQLite regressions. A 38,400-input fixture wrote **152,472 WAL bytes** for two
admission mutations; the live view was **1,726 bytes**. Actual `EXPLAIN QUERY PLAN`
showed indexed bounded seeks for first offers, retries and observation pages.
Another test accounts for 2,400 receipts with amounts above JavaScript's exact
integer range, including repeated deltas, finalization, reorgs and transactional
rollback after an invalid receipt. The worker tests cover preparation/start
timeouts, restart after lost submit, persisted failed attempts, original-horizon
completion and terminal unresolved resume. These are storage/state-machine
tests with explicit controlled adapters, not fresh authentic 38,400-event or
paid network measurements. Targeted lint passed in
`comparison-lint-verified.log`.

## Independent RB-02 review

The replacement-control implementation was independently reviewed for current
authorization, actor/context-bound idempotency, immutable request storage,
canonical quote freshness, full-family reconciliation, source-attempt revision,
active policy and budget revision, lease fencing and positive additional
reservation. A successful operation reports a prepared same-nonce generation;
it does not report chain success. Signing and broadcasting retain the original
nonce family and immutable transaction intent.

The reviewer's replay of `replacement-operations.mjs` passed against a real
disposable PostgreSQL cluster, BFF sessions, SDK and installed operations CLI in
6.74 seconds (`replacement-independent-review.log`). It verifies authorization,
concurrent idempotent submission, actual transaction signatures and unchanged
non-fee fields, conservative stale/cap/balance failures, immutable plan integrity
and session revocation. Execution-layer responses in that test are explicit
fixtures; this result does not claim a live replacement mined on Ethereum.
