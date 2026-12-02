# BB-042–048 / BB-058 implementation and test audit

This audit separates implemented behavior, observed tests and external
qualification. Canonical task definitions are in `docs/18_BACKLOG.md`.
Paths below are relative to the repository unless explicitly labelled evidence.

| Task | Implementation | Current verification | Sources / evidence |
|---|---|---|---|
| BB-042 | COMPLETE: pure deterministic selection and cost/wait decisions; persisted inputs and exact replay | PASS: 12 scheduler tests and every selected plan in the final 600 production ticks | `packages/scheduler/src/{head,weighted,predictor,cost}.ts`; `apps/publisher/src/{queue-plan,dispatch-store}.ts`; evidence `scheduler-unit-verified.log`, `final-full-100000-600.{json,log}` |
| BB-043 | COMPLETE: transactional lane-head summaries, indexed global minimum, bounded producer/lane discovery and indexed successor deadline | PASS: deep and delayed-head SQL regressions; original due-lane-outside-page metadata campaign; final 100,000 genuinely admitted queue | `packages/db/migrations/publisher/{010_lane_queue_heads,021_producer_discovery}.sql`; `apps/publisher/src/{queue-plan,producer-discovery}.ts`; evidence `fairness-and-metrics-verified.log`, `metadata-100000.{json,log}`, `final-full-100000-600.{json,log}` |
| BB-044 | COMPLETE: producer-level byte DRR, whole-record normal reserve, dynamic contiguous successors and new lanes without an extra quantum | PASS: split/unsplit up to 512 streams; third producer, equal and unequal weights, mixed record sizes, cross-page carried-credit comparison | `packages/scheduler/src/weighted.ts`; `apps/publisher/src/producer-discovery.ts`; evidence `scheduler-unit-verified.log`, `fairness-and-metrics-verified.log` |
| BB-045 | COMPLETE: durable round/credit/cursors, revision CAS, progress-only writes, attempt service ledger compensation | PASS: competing CAS has one winner, fresh worker retains state, WAIT has no service debit/reservation, cancellation/replan and nonce recovery suite | `apps/publisher/src/{fair-state,dispatch-store,reconciliation}.ts`; evidence `fairness-and-metrics-verified.log`, `admission-final.log` |
| BB-046 | COMPLETE: exact byte-cost global and per-producer buckets, persisted refill high-water time and manifest service-class entitlement | PASS: existing duplicate/quota tests plus real PostgreSQL distinct-flood and fresh-process refill regression; independent read-only review found no confirmed defect | `apps/publisher/src/admission.ts`; `packages/config/src/admission-policy.ts`; migrations `publisher/{003_admission,014_policy_versions,020_intake_evidence}.sql`; `apps/publisher/test/urgent-quota{,-restart}.mjs`; evidence `admission-final.log`, `urgent-quota-verified.log` |
| BB-047 | COMPLETE: causal complete-bin EWMA and distinct canonical fee observations, cold/reorg reset, stale-quote guard, exact savings comparison | PASS: pure predictor and real PG WAIT/reorg; changing future offers/fees preserves prefix decisions; B5/B7 share tentative fair state. Limited one-seed ablation diagnostics are separate from full research acceptance | `packages/scheduler/src/predictor.ts`; `apps/publisher/src/arrival-observer.ts`; `packages/scheduler/test/predictor.test.mjs`; `apps/benchmark-runner/test/{core-replay,baselines}.test.mjs`; evidence `scheduler-unit-verified.log`, `admission-final.log`; G7 campaign evidence owns the research results |
| BB-048 | COMPLETE: saturation harness, immutable input replay, independent actual SQL tuple counters, bounded candidate and memory observations | PASS diagnostic: final100k/600 p95 75.655 ms, at most523 access-method tuples and159 candidate reads, critical runtime unchanged. Reference qualification remains BLOCKED | `apps/publisher/test/{full-tick-profile,scheduler-profile,discovery-scans,discovery-fairness.test,nfr-host,nfr-runtime}.mjs`; evidence `final-full-100000-600.{json,log}`, `fairness-and-metrics-verified.log` |
| BB-058 | COMPLETE: reproducible admission, full scheduler and restart harnesses with raw measurements and host provenance | Both full diagnostics PASS at their recorded hash: scheduler p95 75.655 ms; actual60s warmup+600s HTTP measurement102.4 accepted/s, p95 6.539 ms, no rejects or unissued requests. Reference-host acceptance BLOCKED by missing confirmed4CPU/8GiB/SSD environment | `apps/publisher/test/{admission-profile,full-tick-profile,restart-intake,restart-sender,nfr-host,nfr-runtime}.mjs`, Reader/consumer restart suites; evidence `admission-full-600-current.{json,json.gz,log}`, final scheduler files; root/release own current RTO evidence |

## Interpretation limits

The full scheduler and full admission measurement use the same observed critical
runtime SHA-256, `eebc018facab8316050302ff20de7c7c5ce99989273c5d2e57acc0d0556aa35d`.
The inventory contains191 files and explicitly records the dirty worktree and
base commit. Each performance harness fails if a tracked runtime file changes
during the run, preserving raw data before that assertion.

After both full runs, a synchronous logging-sink guard was added and regression
tested. Only `packages/observability/dist/logging.js` changed in the191-file
inventory. `runtime-delta-audit.json` preserves both hashes and explains why the
changed sink is outside the actual measured call paths. The final runtime hash
is `a1a310f14b760b06b6489db0b3f0d510ddcc9387e687af3216b78a642fc98ee8`;
separate post-guard smoke reports do not relabel either full measurement.

The current private PostgreSQL data directory is on tmpfs. Enabled `fsync`,
`synchronous_commit` and `full_page_writes` establish the configured database
transaction path; they do not turn tmpfs into SSD storage or prove host-loss
durability. Nine logical CPUs are visible, and effective cgroup CPU/memory limits
are unobserved. Reference-size assertions were not weakened; diagnostic mode
does not close the reference-host gate.

SQL scan observations count actual heap/index access-method tuples. They do not
count internal B-tree comparisons or physical I/O. Pure metadata campaigns,
real signed admission, production prepare/reservation, controlled RPC and paid
finalized network execution remain distinct evidence scopes.

The local BB-046 coverage gap found by this audit is closed by an executed real
PostgreSQL refill/flood/restart test. It is automatically included by the
existing publisher `test:integration` glob. The remaining performance acceptance
blocker is the unavailable qualified reference environment, not an unexecuted
local600-second diagnostic or a vague review status.
