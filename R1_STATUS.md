# BlobBus R1 — выполнение оставшегося плана

Рабочая ветка: `main`. Курсовой выпуск сохранён в `coursework/operations-desk` на `4f5266f`. Исходная main `0bfb5b5` восстановлена из refs оригинального пользовательского архива и fast-forward интегрирована с проверенными улучшениями. [Происхождение веток](infra/evidence/main-continuation-2026-11-30/branch-origin.json).

## Проверка на рабочей машине 2 декабря

История основной ветки восстановлена до `3939207` из двух проверенных частей Git bundle. Курсовая рабочая ветка к этому моменту продвинулась до `9aea128`. В `main` перенесены изолированный чистый запуск, возобновление, восстановление launcher и доступ через Tailscale. Запущенный стенд прошёл создание администратора, публикацию задания, остановку и повтор той же операции после возобновления. В отдельной приватной Electra опубликованное из браузера задание дошло до FINALIZED/AVAILABLE и ACK consumer. Восстановление устаревшей копии остановило sender при неизвестном использованном nonce, повторная доставка сохранила исходный localCommitId. Подробные результаты текущей проверки и различия веток приведены в [реестре интеграции](infra/evidence/main-integration-2026-12-02/README.md).

## Правила состояния

Это рабочий реестр исполнения, а не сертификат приёмки. `IMPLEMENTED_LOCAL_PASS` подтверждает реализацию и указанные локальные проверки; `IMPLEMENTED_QUALIFICATION_BLOCKED` сохраняет конкретное незакрытое условие приёмки. `ARTIFACTS_BASELINE_VERIFIED` относится только к сохранённому курсовому выпуску. Внешние CI, reviewer и учебные действия имеют отдельные состояния. Новый PASS добавляется после выполнения соответствующих assertions. Исходные нормативные требования и frozen входы не меняются ради результата.

## Текущий порядок работ

- [x] Найти исходную main по настоящим Git refs, сохранить ветку курсовой и интегрировать её проверенные исправления.
- [x] Запустить независимый аудит scheduler/G6, исследований/G7 и operational/recovery/release.
- [x] Исправить TCP-стенд, producer fairness и ограничить SQL discovery; полные diagnostic runs 100000/600 и 600 секунд HTTP intake выполнены, exact runtime cutoff сохранён.
- [x] Реализовать полный возобновляемый training→selection→held-out workflow, проверку выбранных параметров, покрытия, ресурсов и независимого replay. Полная матрица остаётся отдельной заблокированной квалификацией; при отсутствии eligible training configuration используется явно отмеченный default.
- [x] Реализовать защищённые метрики, лимит cardinality, структурированные логи, W3C traces, alerts и воспроизводимый security scan workflow; полный image gate остаётся заблокирован findings.
- [x] Исправить release packaging, TCP/SCRAM recovery и checksum completeness; добавить полный шифрованный backup, совместимый restore и независимый Reader rebuild. Финальная операторская квалификация завершилась 11/11 PASS на неизменных source/runtime files.
- [x] Реализовать обязательные operator workflows и `demo:run`; RB-02 проверен через настоящий CLI/BFF/SDK/worker, основная серия13/13 и browser6/6 прошли, normative gates оцениваются отдельно.
- [x] Повторить локальные unit/integration/browser/recovery проверки, сохранить их точные inventories и все отрицательные исходы. Security image gate остаётся открытым по фактическим findings.
- [x] Выполнить чистую offline сборку и отдельную установку кандидата `c0f64e49`; integrity, installed desktop/mobile browser и full backup/restore прошли. Сверены все 88 обязательных задач и 314 требований; [точные результаты](infra/evidence/main-release-2026-11-30/qualification/qualification.json) сохраняют общий R1 BLOCKED и внешний independent-repeat gate.

## Ограничения квалификации 30 ноября и последующие проверки

- Стенд 30 ноября не имел Docker и приватной EL/CL. На рабочей машине 2 декабря запущены Docker, Geth и Lighthouse. На изолированной сети получены квитанции calldata и blob-транзакций и прочитан sidecar.
- Финальный scheduler diagnostic на 100 000 настоящих подписанных событиях и 600 полных тактах дал p95 75.655102 мс при пороге 100 мс; 191 файл runtime не изменился, максимальная выборка составила 523 tuples и 159 candidates. PostgreSQL этого запуска размещён на tmpfs, хост имеет 9 наблюдаемых CPU и неизвестные cgroup/rotational параметры. Это не нормативный стенд 4 vCPU / 8 GiB / SSD, поэтому diagnostic не закрывает G6. [Измерение](infra/evidence/main-scheduler-2026-11-30/final-full-100000-600.json). После него изменена только защита logging sink; измеренный и финальный hashes, точный diff и функциональные smoke сохраняются отдельно в [final verification](infra/evidence/main-scheduler-2026-11-30/final-runtime-verification.json).
- Полный G7 план содержит 5024 группы, включая 19 500 training и 24 000 default held-out policy исполнений. Финальный preflight видит 6 506 315 776 B свободного места при оценке retained inputs/journals 10 181 999 243 264 B; estimateIsBound=false. Preflight и продолжение реализованы. Свежие срезы25/25 и49/49 проверены, финансовый результат UNRESOLVED; полного G7 нет. [Исследовательский отчёт](docs/RESEARCH_R1_STATUS_2026-11-30.md).
- На стенде 30 ноября системные ограничения блокировали запуск MinIO и инъекцию ошибки WAL через strace. На рабочей машине 2 декабря прошли штатные `test:archive`, `test:backup:archive` с native MinIO и `test:fault` со сбоем fsync.
- Точные старые container digests и проверенные свежие кандидаты имеют HIGH/CRITICAL findings; источник JavaScript после исправления зависимостей проходит отдельную проверку, но полный security/release gate не объявляется зелёным.
- Подписанный окончательный ACCEPT требует настоящего доверенного reviewer и фактических пройденных gates; исполнитель не создаёт фиктивное самоодобрение.
- ФИО, утверждение темы, расписание, репетиция, подача и защита остаются внешними учебными фактами. Ранее подтверждённая пользователем двухмашинная схема A (сервер и БД) → B (клиент) принята как пользовательское свидетельство; повторно подтверждать её не требуется.

## Полный обязательный backlog

[Машиночитаемый реестр](infra/evidence/main-continuation-2026-11-30/work-items.json) хранит зависимости, acceptance и evidence. Названия задач взяты из [канонического плана](docs/18_BACKLOG.md); отложенныеBB-201–209 сохраняютP2.

| Задача | Приоритет | Состояние | Исполнитель | Результат по плану |
|---|---|---|---|---|
| BB-001 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Квалифицировать один chain/fork/RPC/EL+CL: send/retrieve blob и calldata, сохранить sanitized evidence |
| BB-002 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Заморозить package/compiler/image/setup versions и capability manifest |
| BB-003 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Создать pnpm monorepo, strict TS, dependency boundaries и scripts contract |
| BB-004 | P0 | IMPLEMENTED_CI_NOT_OBSERVED | integrator | CI least privileges, secretless PR jobs, pinned actions, artifact checksums |
| BB-005 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Общие ID/uint64/hex/domain utilities без float и IO |
| BB-006 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Event/Checkpoint typed data и independent digest vectors |
| BB-007 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Strict ABI codec, exact size estimator, bounded decoder |
| BB-008 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Blob frame pack/unpack и KZG backend wrapper |
| BB-009 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Manifest validator, producer grants, schema byte hashing и demo JSON schemas |
| BB-010 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Fixture corpus: positive digest/ABI/frame и негативные мутации |
| BB-011 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Registry batch methods/events/errors строго по ABI |
| BB-012 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Checkpoint publish/hash/domain helpers и strict signature validation |
| BB-013 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Deploy tooling, codehash/domain verification и deployment manifest |
| BB-014 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Раздельные DB schemas/roles, numeric domains, migration runner |
| BB-015 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Immutable event contents/signatures, lane positions/candidates/conflict evidence |
| BB-016 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Queue/counters/head summaries, indexes и atomic acceptance transaction |
| BB-017 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Batch/attempt/nonce/budget/service ledgers и fencing |
| BB-018 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Reader blocks/publications/occurrences/verification coverage |
| BB-019 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Subscription/delivery/DLQ/snapshot/control models |
| BB-020 | P0 | IMPLEMENTED_LOCAL_PASS | release | Upgrade test и compatible restore data fixtures |
| BB-021 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Producer atomic business+immutable outbox, pending signature recovery |
| BB-022 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Producer HTTP SDK, retry taxonomy, expectedEventId и status polling |
| BB-023 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Fastify strict intake/auth/quotas/idempotency |
| BB-024 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Fork-aware tx builders для обоих transport, gas estimate/caps/balance |
| BB-025 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Durable prepared→signed→send coordinator, one unresolved nonce family/EOA |
| BB-026 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | UNKNOWN reconciliation и safe identical rebroadcast |
| BB-027 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Fee-only replacement lineage и reserve deltas |
| BB-028 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | MVP FIFO/prefix/guard batcher, минимальная propagation deadline потомка и current-cost transport selection |
| BB-029 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Direct fallback SDK со стабильным envelope и отдельным durable sender |
| BB-030 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Publisher archive write/retry и tx evidence export |
| BB-031 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Bounded log scanner, ancestry, finalized tag и atomic scan checkpoint |
| BB-032 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Independent retrieval adapter CL/EL/archive под qualified fork |
| BB-033 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Unified verifier: binding→structure→records→authorization/schema |
| BB-034 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Lane graph, late predecessors, conflicts, canonical prefix |
| BB-035 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Nonfinal reorg handling и finalized conflict HALT |
| BB-036 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Read API, stable snapshots, safe payload visibility и SSE hints |
| BB-037 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Delivery poll/lease/ACK/NACK, remote cursor, retry/DLQ |
| BB-038 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Consumer SDK и SQLite inbox/business/cursor transaction |
| BB-039 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Demo GPU lifecycle projection и deterministic acceptance fixture |
| BB-040 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Checkpoint reader states и full signed bound verification |
| BB-041 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Independent full restore/backfill, gap report и archive coverage |
| BB-042 | P1 | IMPLEMENTED_LOCAL_PASS | scheduler | Pure policy input/output, deterministic tie-break и explain schema |
| BB-043 | P1 | IMPLEMENTED_LOCAL_PASS | scheduler | Indexed global deadline summary и оптимизация descendant propagation для bounded100000queue |
| BB-044 | P1 | IMPLEMENTED_LOCAL_PASS | scheduler | Producer-level DRR, normal reserve20%, dynamic virtual heads |
| BB-045 | P1 | IMPLEMENTED_LOCAL_PASS | scheduler | Durable credit/round/cursor, progress-only CAS, attempt ledger compensation |
| BB-046 | P1 | IMPLEMENTED_LOCAL_PASS | scheduler | Urgent global/per-producer byte token buckets и policy entitlements |
| BB-047 | P1 | IMPLEMENTED_LOCAL_PASS | scheduler | Causal EWMA wait policy, stale/orphaned quote guard |
| BB-048 | P1 | IMPLEMENTED_DIAGNOSTIC_PASS | scheduler | Scheduler saturation/100000queue profiling и fairness invariants |
| BB-049 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Scoped API keys/RBAC, BFF sessions, CSRF, audit |
| BB-050 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Исходные navigation shells и Explorer: independent states, events/occurrences/gaps/conflicts |
| BB-051 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Базовый policy editor/control API MVP: revision/dry-run/activation/history/safe flush; full-scheduler fields расширяются после M5 |
| BB-052 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Benchmark Lab: preset selection/run status/comparison/export |
| BB-053 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Compose profiles, health/readiness, limits и graceful shutdown |
| BB-054 | P0 | IMPLEMENTED_LOCAL_PASS | integrator | Structured logs/traces/metrics, cardinality limits и redaction |
| BB-055 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Alerts и numbered operational runbooks |
| BB-056 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Backup/export bundle и isolated restore drill |
| BB-057 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Threat model review, quotas/body bounds, archive SSRF/XSS defenses |
| BB-058 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | scheduler | Reference-host performance tests и reproducible profiles |
| BB-059 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Release promotion/rollback rehearsal без tx/history deletion |
| BB-060 | P1 | IMPLEMENTED_LOCAL_PASS | research | Freeze hypotheses, metrics, workload matrix, tuning budget и seeds |
| BB-061 | P1 | IMPLEMENTED_LOCAL_PASS | research | 8 comparator presets на общем codec/admission/fee engine |
| BB-062 | P1 | IMPLEMENTED_LOCAL_PASS | research | Workload/fee trace generators и deterministic replay harness |
| BB-063 | P1 | IMPLEMENTED_LOCAL_PASS | research | Benchmark run lifecycle, resumable export/checksums и analysis API |
| BB-064 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | research | Calibrate simulated gas against real execution на каждом fork |
| BB-065 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | research | Training/held-out paired comparisons и ablations |
| BB-066 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | research | Research report и корректная формулировка собственного вклада |
| BB-067 | P0 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Сквозная P0 acceptance campaign G0–G4 |
| BB-068 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | R1 campaign G5–G7 и новые APP/CLOUD, предварительная traceability evidence |
| BB-069 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Clean-room setup/run/recovery, README/API/runbooks и полный release/course bundle |
| BB-070 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Ownership handoff, known limitations, roadmap, version freeze и финальное закрытие G8 |
| BB-071 | P1 | EXTERNAL_ACTION_REQUIRED | integrator | Матрица12критериев, metadata темы/подразделения/личного календаря и полный scope v1.1 |
| BB-072 | P1 | ARTIFACTS_BASELINE_VERIFIED | integrator | Class/sequence UML, data dictionaries и UI prototype/rationale для полного состава |
| BB-073 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | JobDraft/reservations/receipts/audit migrations, backfill и общий JobCreated transaction helper |
| BB-074 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Private CRUD API, granular jobGrants, revision/idempotency/quota, trusted BFF actor |
| BB-075 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Publish атомарно связывает draft/business/outbox/lane/receipt; crash/delete/publish races |
| BB-076 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Jobs/new/detail CRUD и публикация, самостоятельный Users onboarding, local status UI |
| BB-077 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | integrator | Квалифицировать настоящую общую PostgreSQL на сервере A либо у hosted provider, отдельные schema/roles, TLS и migrations |
| BB-078 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Cloud repositories/views/notes/profile, context/RLS, CAS, quota locks, sanitized receipts |
| BB-079 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Owner provisioning и local/cloud partial-failure recovery без distributed ACID |
| BB-080 | P1 | IMPLEMENTED_LOCAL_PASS | integrator | Workspace/profile/shared views/notes UI, second-device refresh и conflict/outage states |
| BB-081 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Полная APP/CLOUD security/fault/functional campaign с фактическими artifacts |
| BB-082 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Course-demo HTTPS, remote backup/restore, credentials rotation и RB-13/RB-14 |
| BB-083 | P1 | ARTIFACTS_BASELINE_VERIFIED | integrator | Отчёт: введение/аналоги/проектирование/результаты/заключение, bibliography map |
| BB-084 | P1 | ARTIFACTS_BASELINE_VERIFIED | integrator | Полная actual userguide,45SC plan, local/cloud CRUD, code excerpts фактического release |
| BB-085 | P1 | ARTIFACTS_BASELINE_VERIFIED | integrator | Собрать официальный отчёт DOCX/PDF,autoTOC,format/styles,figure/table refs и render QA |
| BB-086 | P1 | ARTIFACTS_BASELINE_VERIFIED | integrator | Презентация,live script,ответы,optional video,репетиция на frozen release |
| BB-087 | P1 | IMPLEMENTED_QUALIFICATION_BLOCKED | release | Сверить C1–C4 и всю расширенную traceability; сформировать учебный submission candidate |
| BB-088 | P1 | EXTERNAL_ACTION_REQUIRED | integrator | Зафиксировать фактическую подачу/защиту/замечания и выполнить оставшиеся разрешённые исправления |

## Полнота аудита

Все 88 обязательных задач сопоставлены с существующими implementation/test paths; не осталось неразобранных `REVIEW_PENDING`. [Карта кода](infra/evidence/main-continuation-2026-11-30/implementation-map.json) и [обратная трассировка требований](infra/evidence/main-continuation-2026-11-30/requirement-trace.json) не присваивают требованиям автоматический PASS. Машиночитаемый реестр хранит конкретное незакрытое условие каждого blocked/external пункта.

Для academic entries указан sourceRevision `4f5266f` и sourceBundle `preserved-coursework`. Эти файлы включаются в полный source ZIP и Git history; standalone runtime candidate ориентирован на инженерные компоненты.
