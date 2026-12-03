# 18. Декомпозиция на задачи реализации

Таблица — готовая основа issue tracker. Это задачи будущей разработки, а не выполненные tickets. `BB-xxx` — стабильные номера; P0/P1/P2 имеют смысл из раздела00. В каждой задаче Definition of Done раздела17 применяется дополнительно к указанному результату. Оценка трудоемкости уточняется после M0; story points не выдаются за человеко-дни.

## 1. Foundation и протокол

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-001 | P0 CH | Квалифицировать один chain/fork/RPC/EL+CL: send/retrieve blob и calldata, сохранить sanitized evidence | Нет | G0, REQ-ARCH-006, REQ-CHAIN-006 |
| BB-002 | P0 TL | Заморозить package/compiler/image/setup versions и capability manifest | BB-001 | Clean repeat, REQ-NFR-006 |
| BB-003 | P0 BE | Создать pnpm monorepo, strict TS, dependency boundaries и scripts contract | BB-002 | Types/build/import checks |
| BB-004 | P0 CH | CI least privileges, secretless PR jobs, pinned actions, artifact checksums | BB-003 | REQ-OPS-010, CI evidence |
| BB-005 | P0 TL | Общие ID/uint64/hex/domain utilities без float и IO | BB-003 | Boundary2^53/2^64, REQ-PROTO-014 |
| BB-006 | P0 TL | Event/Checkpoint typed data и independent digest vectors | BB-005 | JS/Solidity equality, REQ-PROTO-001 |
| BB-007 | P0 BE | Strict ABI codec, exact size estimator, bounded decoder | BB-005 | Fuzz offsets/padding/count, REQ-PROTO-003 |
| BB-008 | P0 CH | Blob frame pack/unpack и KZG backend wrapper | BB-001,007 | Roundtrip/corrupt fixtures, REQ-PROTO-004 |
| BB-009 | P0 BE | Manifest validator, producer grants, schema byte hashing и demo JSON schemas | BB-005 | Digest/schema tamper tests |
| BB-010 | P0 QA | Fixture corpus: positive digest/ABI/frame и негативные мутации | BB-006..009 | Independent implementations, no funded keys |

## 2. Контракт и данные

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-011 | P0 CH | Registry batch methods/events/errors строго по ABI | BB-006..008 | Foundry tests, REQ-CHAIN-001..003 |
| BB-012 | P0 CH | Checkpoint publish/hash/domain helpers и strict signature validation | BB-006,011 | REQ-CHAIN-004, replay/old checkpoint |
| BB-013 | P0 CH | Deploy tooling, codehash/domain verification и deployment manifest | BB-011,012 | Fresh deployment receipts |
| BB-014 | P0 BE | Раздельные DB schemas/roles, numeric domains, migration runner | BB-003,009 | Unauthorized cross-schema access fails |
| BB-015 | P0 BE | Immutable event contents/signatures, lane positions/candidates/conflict evidence | BB-014 | Two genuine variants preserved |
| BB-016 | P0 BE | Queue/counters/head summaries, indexes и atomic acceptance transaction | BB-015 | Concurrent accept/duplicate/conflict |
| BB-017 | P0 BE | Batch/attempt/nonce/budget/service ledgers и fencing | BB-014,016 | Constraint/crash tests |
| BB-018 | P0 BE | Reader blocks/publications/occurrences/verification coverage | BB-014,015 | Repeated scan and orphaned history |
| BB-019 | P0 BE | Subscription/delivery/DLQ/snapshot/control models | BB-018 | One lease/lane, bounded snapshots |
| BB-020 | P0 CH | Upgrade test и compatible restore data fixtures | BB-014..019 | Migration report, no silent data loss |

## 3. Producer, publisher и chain coordinator

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-021 | P0 BE | Producer atomic business+immutable outbox, pending signature recovery | BB-006,009 | REQ-REL-001, crash before/after commit |
| BB-022 | P0 BE | Producer HTTP SDK, retry taxonomy, expectedEventId и status polling | BB-021 | 200/202/409/422/429/503 contract tests |
| BB-023 | P0 BE | Fastify strict intake/auth/quotas/idempotency | BB-016,022 | REQ-REL-002, duplicate does not renew deadline |
| BB-024 | P0 CH | Fork-aware tx builders для обоих transport, gas estimate/caps/balance | BB-001,008,013 | Real tx roundtrip, infeasible gas case |
| BB-025 | P0 BE | Durable prepared→signed→send coordinator, one unresolved nonce family/EOA | BB-017,024 | Raw bytes saved before broadcast |
| BB-026 | P0 CH | UNKNOWN reconciliation и safe identical rebroadcast | BB-025 | Lost response, unknown consumed nonce |
| BB-027 | P0 CH | Fee-only replacement lineage и reserve deltas | BB-026 | Late original inclusion, immutable bytes |
| BB-028 | P0 BE | MVP FIFO/prefix/guard batcher, минимальная propagation deadline потомка и current-cost transport selection | BB-023..027 | Both modes, no missing predecessor |
| BB-029 | P0 BE | Direct fallback SDK со стабильным envelope и отдельным durable sender | BB-021,024,026 | Publisher late duplicate, expenses preserved |
| BB-030 | P0 CH | Publisher archive write/retry и tx evidence export | BB-008,025 | Storage outage/retry, immutable object |

## 4. Reader и consumer

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-031 | P0 BE | Bounded log scanner, ancestry, finalized tag и atomic scan checkpoint | BB-013,018 | Range retry, no skipped block |
| BB-032 | P0 CH | Independent retrieval adapter CL/EL/archive под qualified fork | BB-001,008,030,031 | Full blob without publisher DB |
| BB-033 | P0 TL | Unified verifier: binding→structure→records→authorization/schema | BB-006..009,032 | Mixed invalid batch cases |
| BB-034 | P0 BE | Lane graph, late predecessors, conflicts, canonical prefix | BB-015,033 | 3→1→2, equivocation, independent lane continues |
| BB-035 | P0 CH | Nonfinal reorg handling и finalized conflict HALT | BB-031,034 | Controlled fork test |
| BB-036 | P0 BE | Read API, stable snapshots, safe payload visibility и SSE hints | BB-019,034 | Pagination consistency/expiry/slow client |
| BB-037 | P0 BE | Delivery poll/lease/ACK/NACK, remote cursor, retry/DLQ | BB-019,034 | Concurrent poll, stale ACK, no skip |
| BB-038 | P0 BE | Consumer SDK и SQLite inbox/business/cursor transaction | BB-009,037 | Commit-before-ACK fault tests |
| BB-039 | P0 QA | Demo GPU lifecycle projection и deterministic acceptance fixture | BB-021,038 | 60events, expected per-lane projections |
| BB-040 | P1 BE | Checkpoint reader states и full signed bound verification | BB-012,034 | Empty/older/conflicting/unresolved checkpoint |
| BB-041 | P0 CH | Independent full restore/backfill, gap report и archive coverage | BB-032..038 | Empty DB restore with publisher blocked |

## 5. Полный scheduler

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-042 | P1 TL | Pure policy input/output, deterministic tie-break и explain schema | BB-028 | Replay same snapshot identical plan |
| BB-043 | P1 BE | Indexed global deadline summary и оптимизация descendant propagation для bounded100000queue | BB-016,042 | Due lane outside discovery page |
| BB-044 | P1 TL | Producer-level DRR, normal reserve20%, dynamic virtual heads | BB-042,043 | Stream split, mixed sizes/classes |
| BB-045 | P1 BE | Durable credit/round/cursor, progress-only CAS, attempt ledger compensation | BB-017,044 | Empty plan/WAIT/replan no double-credit |
| BB-046 | P1 BE | Urgent global/per-producer byte token buckets и policy entitlements | BB-023,044 | Duplicate/flood/restart refill |
| BB-047 | P1 TL | Causal EWMA wait policy, stale/orphaned quote guard | BB-024,042..046 | Future leakage test, ablations |
| BB-048 | P1 QA | Scheduler saturation/100000queue profiling и fairness invariants | BB-043..047 | REQ-NFR-002, bounded memory/scans |

## 6. UI, security и эксплуатация

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-049 | P0 BE | Scoped API keys/RBAC, BFF sessions, CSRF, audit | BB-023,036 | Role matrix negative cases |
| BB-050 | P0 FE | Исходные navigation shells и Explorer: independent states, events/occurrences/gaps/conflicts | BB-036,049 | UI E2E and keyboard navigation |
| BB-051 | P0 FE | Базовый policy editor/control API MVP: revision/dry-run/activation/history/safe flush; full-scheduler fields расширяются после M5 | BB-028,049 | Conflict409, no manifest mutation |
| BB-052 | P1 FE | Benchmark Lab: preset selection/run status/comparison/export | BB-049,063 | No fake data or implied measured savings |
| BB-053 | P0 CH | Compose profiles, health/readiness, limits и graceful shutdown | BB-003,020,025,038 | Slow deps/SIGTERM/SIGKILL |
| BB-054 | P0 BE | Structured logs/traces/metrics, cardinality limits и redaction | BB-025,031,037 | Secret tests, bounded series |
| BB-055 | P1 CH | Alerts и numbered operational runbooks | BB-054 | Fault→alert→operator action evidence |
| BB-056 | P1 CH | Backup/export bundle и isolated restore drill | BB-020,030,041 | Measured DR RPO/RTO |
| BB-057 | P0 TL | Threat model review, quotas/body bounds, archive SSRF/XSS defenses | BB-049,050,051,053,054 | Security test report |
| BB-058 | P1 QA | Reference-host performance tests и reproducible profiles | BB-048,053 | Admission/scheduler/RTO targets with raw data |
| BB-059 | P1 CH | Release promotion/rollback rehearsal без tx/history deletion | BB-055,056 | Reconcile before resume |

## 7. Исследование, приемка и передача

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-060 | P1 QA | Freeze hypotheses, metrics, workload matrix, tuning budget и seeds | BB-042, reference sources | Preregistered experiment manifest |
| BB-061 | P1 TL | 8 comparator presets на общем codec/admission/fee engine | BB-047,060 | No privileged resources/future information |
| BB-062 | P1 QA | Workload/fee trace generators и deterministic replay harness | BB-060,061 | Same offered cohort per paired run |
| BB-063 | P1 BE | Benchmark run lifecycle, resumable export/checksums и analysis API; LOCAL_150GB lossless store, durable checkpoints и streaming resolver по стендовому §24 | BB-062 | Incomplete run retained; exact full roundtrip; pause/reboot/resume; LS-38–42, без сокращения матрицы |
| BB-064 | P1 QA | Calibrate simulated gas against real execution на каждом fork | BB-024,063 | Error distribution и model correction |
| BB-065 | P1 QA | Training/held-out paired comparisons и ablations | BB-058,064 | Raw runs, intervals, negative results |
| BB-066 | P1 TL | Research report и корректная формулировка собственного вклада | BB-065 | Strong baseline comparison, limitations |
| BB-067 | P0 QA | Сквозная P0 acceptance campaign G0–G4 | BB-039,041,049,053,057 | All mandatory P0 assertions pass |
| BB-068 | P1 QA | R1 campaign G5–G7 и новые APP/CLOUD, предварительная traceability evidence | BB-040,055..059,065..067,081,082 | No unresolved S0/S1, G5–G7 ready; G8 после BB-069/070 |
| BB-069 | P1 TL | Clean-room setup/run/recovery, README/API/runbooks и полный release/course bundle; общий возобновляемый стендовый цикл в 150 GB + 50 GB | BB-068,087 | Другой инженер повторяет demo; LS-37–43 проверяют полный storage/continuity контракт |
| BB-070 | P1 TL | Ownership handoff, known limitations, roadmap, version freeze и финальное закрытие G8 | BB-069 | Подписанный финальный G0–G8 acceptance record |

## 8. Дополнения полного R1 для курсовой

Исходные BB-001–070 сохранены. ДополнительныеP1 задачи обязательны адаптированной поставке; BB-088 фиксирует внешний учебный факт после готовности release и не является зависимостью технической сборки. Требования и оценки из PDF не заменяют полный инженерный scope.

Для BB-077–082 применяется подтверждённая владельцем топология §24.1–24.2: сервер и настоящая PostgreSQL на машине A, физически другой клиент B. Hosted provider и третий узел необязательны. Логическое разделение stores, TLS/RLS/CAS, visibility и изолированный restore сохраняются. Источник прежнего двухмашинного запуска — `USER_CONFIRMED`; это не подмена новых измерений или фактических outcomes отдельных тестов.

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-071 | P1 TL | Матрица12критериев, metadata темы/подразделения/личного календаря и полный scope v1.1 | Нет | C0, REQ-COURSE-001,002; unknown значения явно отмечены |
| BB-072 | P1 TL | Class/sequence UML, data dictionaries и UI prototype/rationale для полного состава | BB-071,014,021 | REQ-COURSE-008..010, актуальные diagrams и объяснение |
| BB-073 | P1 BE | JobDraft/reservations/receipts/audit migrations, backfill и общий JobCreated transaction helper | BB-021,072 | REQ-APP-001,003,005,014; T-APP-001,003,005 |
| BB-074 | P1 BE | Private CRUD API, granular jobGrants, revision/idempotency/quota, trusted BFF actor | BB-073,049 | REQ-APP-002,004,008,010,013; T-APP-002,004,008,009,012 |
| BB-075 | P1 BE | Publish атомарно связывает draft/business/outbox/lane/receipt; crash/delete/publish races | BB-074,022 | REQ-APP-006,007,009,017,018; T-APP-006,007,008 |
| BB-076 | P1 FE | Jobs/new/detail CRUD и публикация, самостоятельный Users onboarding, local status UI | BB-075,050,051 | REQ-APP-002,011,015,016; T-APP-002,009,010 |
| BB-077 | P1 CH | Квалифицировать настоящую общую PostgreSQL на сервере A либо у hosted provider, отдельные schema/roles, TLS и migrations | BB-071,014 | REQ-CLOUD-001..005; реальные persistence/RLS и доступ клиента B через BFF, Supabase необязателен; mock и один test host не подменяют двухмашинную топологию |
| BB-078 | P1 BE | Cloud repositories/views/notes/profile, context/RLS, CAS, quota locks, sanitized receipts | BB-077,049 | REQ-CLOUD-002,004..007,010..012; T-CLOUD-002,004..007,010 |
| BB-079 | P1 BE | Owner provisioning и local/cloud partial-failure recovery без distributed ACID | BB-078,074 | REQ-CLOUD-014, T-CLOUD-011; session revoke и grants |
| BB-080 | P1 FE | Workspace/profile/shared views/notes UI, second-device refresh и conflict/outage states | BB-078,079,050 | REQ-CLOUD-008,009,016,018; T-CLOUD-007..009 |
| BB-081 | P1 QA | Полная APP/CLOUD security/fault/functional campaign с фактическими artifacts | BB-075,076,080,057 | T-APP-001..012, T-CLOUD-001..012; traceability PASS/FAIL/BLOCKED |
| BB-082 | P1 CH | Course-demo HTTPS, remote backup/restore, credentials rotation и RB-13/RB-14 | BB-077,080,056 | REQ-CLOUD-013,015..017; restore/health/2device evidence |
| BB-083 | P1 TL | Отчёт: введение/аналоги/проектирование/результаты/заключение, bibliography map | BB-072,066 | REQ-COURSE-006..010,015,016; T-COURSE-002..004,006,007 |
| BB-084 | P1 FE | Полная actual userguide,45SC plan, local/cloud CRUD, code excerpts фактического release | BB-076,080,081,082,052 | REQ-COURSE-011..014,017; SC-045 только если AI внедрён |
| BB-085 | P1 TL | Собрать официальный отчёт DOCX/PDF,autoTOC,format/styles,figure/table refs и render QA | BB-083,084 | REQ-COURSE-003..005,018; T-COURSE-001,005,007 |
| BB-086 | P1 TL | Презентация,live script,ответы,optional video,репетиция на frozen release | BB-085,081,066 | REQ-COURSE-019,020; T-COURSE-012, C4 |
| BB-087 | P1 QA | Сверить C1–C4 и всю расширенную traceability; сформировать учебный submission candidate | BB-081,082,085,086,068 | Все12базовых критериев имеют доказательства готовности; C5 ещё не выдуман |
| BB-088 | P1 TL | Зафиксировать фактическую подачу/защиту/замечания и выполнить оставшиеся разрешённые исправления | BB-070,087 | C5; подтверждения внешних действий, оценка только фактическая |

## 9. P2 — отдельная будущая работа

| Ticket | Идея | Условие начала |
|---|---|---|
| BB-201 | BAM/ERC-8180 adapter | Пин стандарта/commit, mapping подписи/nonce/codec и conformance suite |
| BB-202 | Multi-blob / multi-app / shared segments | R1 доказал пользу; новый codec/version и packing/fee benchmarks |
| BB-203 | ERC-1271/BLS/aggregate signatures | Threat model, совместимый domain и измеренная экономическая причина |
| BB-204 | Динамическая rotation/grant governance | Формальная семантика revocation, epochs, historical authorization |
| BB-205 | Несколько publisher EOA и active-active | Durable ownership/nonce/account budget/fairness redesign |
| BB-206 | Шифрование или ZK workload proof | Явный privacy/verification use case и отдельные security/crypto review |
| BB-207 | Production SaaS/multi-chain | Отдельный scope, tenant isolation, operational SLA и расходы |
| BB-208 | Внешние idempotent effect adapters | Downstream contract/recovery tests, не универсальное обещание exactly-once |
| BB-209 | Optional trained AI analyst для benchmark агрегатов | Отдельный model/API contract, grounding/security/cost tests и actual input/output UI; не EWMA и не обязательный base100 |

## 10. Шаблон issue

```markdown
# BB-xxx: конкретное поведение
Приоритет: P0/P1/P2
Этап и owner:
Требования: REQ-...
Зависимости: BB-...

## Зачем
Какой наблюдаемый дефект/необходимость закрывается.

## Контракт
Входы, выходы, типы, состояния, ошибки, пределы, authorization.

## Изменения
Модули, DB transaction/migration, config version impact.

## Приемка
Given/When/Then, T-IDs, exact fixtures и artifact evidence.

## Отказы и восстановление
Повтор, crash, timeout, race, rollback/reconcile.

## Завершение
Review, тесты, документация, traceability, known limitations.
```
