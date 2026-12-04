# BlobBus R1 — выполнение оставшегося плана

Рабочая ветка: `main`. Исторический курсовой выпуск `4f5266f` сохранён; итоговый пользовательский bundle содержит отдельно курсовую ветку `a6581b6`. Исходная main `0bfb5b5` восстановлена из refs оригинального пользовательского архива и fast-forward интегрирована с проверенными улучшениями. [Происхождение веток 30 ноября](infra/evidence/main-continuation-2026-11-30/branch-origin.json).

## Проверка образов EL/CL для CI, 4 декабря 2026 года

На linux/amd64 Trivy 0.76.2 обнаружил 13 HIGH и 2 CRITICAL в официальном Geth v1.17.11, а также 2 HIGH в Lighthouse v8.3.3. Оба исходных кандидата проверены по digest одной базой уязвимостей от 4 декабря. Для замены этих образов потребовались собственные сборки и проверка совместимости Electra. [Результаты сканирования кандидатов](infra/evidence/ci-remediation-2026-12-04/el-cl-candidates.json).

На опубликованных по digest Geth 1.16.9 и генераторе genesis с прежним Lighthouse 7.1.0 прошёл новый BB-001 на Electra. Для type 2 и type 3 получены успешные receipts, для blob проверены все 131072 bytes и KZG proof. Сканирование образов Geth и genesis дало соответственно 199 и 175 пакетов, ноль HIGH/CRITICAL и секретов. [Проверка передачи](infra/evidence/ci-remediation-2026-12-04/geth-genesis-electra.json), [публикация Geth](https://github.com/galetaa/BlobBus/actions/runs/47393825934), [публикация генератора](https://github.com/galetaa/BlobBus/actions/runs/47393535492).

PostgreSQL 17.12 опубликован одним индексом для amd64 и arm64. На обеих архитектурах проверены SCRAM, SQL, перезапуск, резервная копия и восстановление. Локально при запуске Compose с опубликованным образом прошли миграции и повторное чтение данных после остановки. Для старого тома Debian проверен отдельный логический перенос с сохранением исходной копии. [Публикация PostgreSQL](https://github.com/galetaa/BlobBus/actions/runs/47394720657), [порядок переноса](infra/images/postgres/README.md).

Lighthouse 8.3.3 прошёл сканирование и запуск клиента. В сети Electra валидатор опубликовал calldata, но отказался публиковать блок с blob. Для действующего стенда эта версия отклонена. [Результат проверки](infra/evidence/ci-remediation-2026-12-04/lighthouse-8.3.3-electra.json).

Для S3-архива опубликован SILO под именем `blobbus-minio`. В нативных проверках amd64 и arm64 подтверждены чтение существующих версий MinIO, удержание объектов, условная запись, подписанное чтение и сохранность после перезапуска. В исходном Trivy-отчёте каждой платформы осталась одна HIGH, CVE-2026-39414. Независимая проверка связала исправленный исходный код с бинарниками из подписанного выпуска и точными манифестами. Владелец разрешил VEX для этих двух образов. [Публикация](https://github.com/galetaa/BlobBus/actions/runs/47396552802), [решение и контрольные суммы](scripts/security/silo-review.md), [OpenVEX](scripts/security/silo-vex.json).

Для Electra опубликован и закреплён Lighthouse 8.1.3 с обновлёнными зависимостями. На точных образах из GHCR заново проверены calldata, blob и независимое чтение 131072 bytes с проверкой KZG. Сканирование Lighthouse охватило 92 системных пакета и 981 пакет Rust. Обнаружено ноль HIGH/CRITICAL и секретов. [Публикация Lighthouse](https://github.com/galetaa/BlobBus/actions/runs/47400066829), [действующие клиенты и квитанции M0](infra/m0/electra-current.json).

В чистой копии выпуска полный Trivy проверил 305 пакетов исходного дерева и семь образов с учётом платформ. Все восемь проверок прошли. При сканировании рабочего каталога в сохранённом окружении идущего исследования обнаружены одна CRITICAL, три HIGH и одна MEDIUM. Все пять относятся к `.blobbus-stand/environment/full-r1-runtime/pnpm-lock.yaml` (`cross-spawn`, `minimatch`, `ws`). В исходниках выпуска версии исправлены. Для воспроизводимости запущенная кампания сохраняет своё исходное окружение.

Полный прикладной тест на пяти образах, скачанных из GHCR по digest, прошёл за 12 минут 48 секунд на отдельной сети Electra. Браузер получил квитанцию. Reader проверил подпись и KZG, а спустя 11 минут 29 секунд после первого наблюдения блока зафиксировал финальность. Consumer создал задание, подтвердил доставку и сохранил курсор 1, совпавший с серверным. После перезапуска сохранились черновик, сессия и финализированная квитанция. Архивная копия в момент чтения имела статус `PENDING`. У транспортного и прикладного тестов разные генезисы и квитанции. [Измерения, образы и подтверждение доставки](infra/evidence/ci-remediation-2026-12-04/published-application.json).

## Уточнение стендового ТЗ: 150 GB + 50 GB, 3 декабря 2026 года

По прямому указанию владельца прежний план выделить многотерабайтное рабочее хранилище заменён hard limits **150000000000 bytes** на research/evidence и **50000000000 bytes** на окружение, включая временные файлы и резервы. [Полное ТЗ версии 1.1](docs/LOCAL_STAND_COMPLETION_TZ.md) содержит 24 раздела; новый §24 определяет compact lossless storage, bounded execution/replay/export, quotas, durable checkpoints и полный цикл с нуля с pause/reboot/resume. [Чек-лист](docs/LOCAL_STAND_CHECKLIST.json) содержит 43 задачи; [профиль](docs/LOCAL_STAND_PROFILE_150GB.json) и [порядок запуска](docs/LOCAL_STAND_START_150GB.md) явно обозначают будущие команды, требующие реализации.

Аудит кода установил: исторические 10.18 TB являются аналитической суммой всех 5024 групп в прежнем layout; текущий preflight считает весь остаток до применения `--max-runs`. Journals уже gzip, corpus общий внутри группы. Существующий campaign resume сохраняет завершённые группы, но interrupted group повторяется целиком; настоящего mid-run simulation checkpoint и общего G0–G8 controller нет.

- [x] Переписать ТЗ под оба hard cap без обязательного внешнего архива и без сокращения frozen matrix.
- [x] Задать полное сохранение original streams/observations/negative attempts, exact roundtrip, decoder closure и legacy compatibility.
- [x] Согласовать старт с нуля, паузы, SIGINT/SIGTERM/SIGKILL, перезагрузку, real-time measurement boundaries и RS-01–26.
- [ ] LS-37–41: реализовать и квалифицировать storage/quotas/controller/checkpoints/streaming readers и fault handling.
- [ ] LS-42: выполнить заранее объявленные representative capacity pilots и обосновать compact retained forecast/ancillary peak.
- [ ] LS-43: пройти полный фактический цикл в обоих пределах; затем LS-36 завершает review и подписанный итог.

Эта задача меняет документацию. Production runtime, frozen research inputs, wire bytes, зависимости, миграции, отчёт и презентация сохранены. **Вместимость всей кампании в 150 GB пока не измерена; новый режим IMPLEMENTATION_REQUIRED, полный R1 остаётся BLOCKED.** Документальные проверки не являются исполнением новых storage/recovery tests. При нехватке места предусмотрена сохранная пауза, а не удаление результатов или скрытое сокращение матрицы.

## Доведение реализации и стендовое ТЗ от 3 декабря 2026 года

Новая проверка продолжает принятую историю `ce36480`, включая итоговый пользовательский runtime `5b06fb3`. В `6860a92a04df66e1f6fd2d84a07254e29566ffbf` исправлены шесть выявленных дефектов: проверка identity metadata Reader, повтор UI-команд после любого 5xx, безопасное восстановление policy storage, IPv6 cloud SQL hostname, ложная экономия на пустой finalized cohort и несвязанный с результатом replay proof. Завершены требуемые §24.7 cloud/JobDraft metrics. Независимый review дополнительно проверил отсутствие влияния telemetry на HTTP/COMMIT, учёт HEAD и lifecycle observers.

На зафиксированном runtime прошли ESLint, TypeScript, полная сборка, **236 Node.js + 32 Python unit**, **56 integration**, **6 Foundry tests**, protocol vectors, настоящий PostgreSQL TLS/RLS, cloud desktop/mobile и policy browser regressions. Release/security tooling и dependency inventory также проверены. [Подробный текущий аудит](infra/evidence/r1-completion-2026-12-03/README.md) и [точные журналы команд](infra/evidence/r1-completion-2026-12-03/verification.json) отделены от исторических запусков. Frozen протокол, schemas, lockfile и SQL migrations сохранены.

- [x] Сверить core/delivery, scheduler/research, UI/cloud и эксплуатационные границы по действующему ТЗ.
- [x] Исправить обнаруженные доступные программные пробелы, провести независимый просмотр и общие проверки.
- [x] Подготовить [полное ТЗ для локального стенда](docs/LOCAL_STAND_COMPLETION_TZ.md), [машинный список работ](docs/LOCAL_STAND_CHECKLIST.json) и актуальные инструкции AGENTS.
- [ ] На стенде завершить окончательную EL/CL, APP/CLOUD/HTTPS, archive/DR и image security qualification.
- [ ] Реализовать и проверить live A7/W7 competing-branch driver по отдельному контракту; текущие controlled-RPC tests не заменяют эту работу.
- [ ] Выполнить нормативный G6, полную G7 матрицу и независимый повтор.
- [ ] Провести clean installation/promotion/rollback окончательного release, CI observation, ownership handover и действительное подписанное решение.

Полный R1 по-прежнему **BLOCKED**. В текущей среде нет Docker/Kurtosis; новый полный image scan и физическая установка не выполнялись. Исторический preflight прежнего файлового представления остановлен с `BLOCKED_RESOURCE`: оценка **10 197 229 809 664 B** при наблюдавшихся **11 891 138 560 B**, `estimateIsBound=false`. Это сохранённый результат старого estimator, не актуальное требование к диску владельца: новый контракт 150 GB + 50 GB задан выше. Полная network matrix содержит 144 arms; 100.8 часов составляют только их заранее определённые измерительные окна, не уже выполненную полную кампанию.

Отчёт и презентация не входят в новую инженерную задачу и сохранены. Учебная сдача/защита и ранее подтверждённая пользователем допустимая топология не требуют нового запроса разрешения; они не подменяют новую техническую квалификацию.

## Проверка итогового пользовательского патча и документов от 2 декабря

За основу принят `5b06fb3`; его продуктовые исходники сохранены без изменений. После повторной проверки добавлены только дополнительные browser assertions (`9876ce8`), отчёт, презентация и материалы проверки. 232 Node.js +30 Python unit, 50 integration, 6 Foundry tests, 8 browser invocations и целевые recovery/discovery проверки прошли. Точные границы и все ранние неуспешные попытки запуска инструментов сохранены в [отдельном реестре](infra/evidence/main-patch-review-2026-12-02/verification.json).

Новые документы описывают текущий main, его команды и пользовательский путь; предыдущий курсовой комплект сохранён как история. Повторный локальный PASS не закрывает нормативные G6/G7, image security gate или внешнюю приёмку. Ниже сохранены исходные датированные результаты; текущая проверка не подменяет их условия.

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
