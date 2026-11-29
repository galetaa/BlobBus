# 14. Разработка, окружения, выпуск и эксплуатация

**Версия:** 1.1.0. Этот документ определяет требуемые артефакты и команды будущего репозитория. Архив ТЗ не содержит исполняемую реализацию, Compose stack или готовые scripts. Примеры команд станут исполнимыми после реализации соответствующих задач backlog.

Independent reader restore для фиксированного finalized range обязателен уже в P0. Checkpoint signing/relay и проверка полноты до подписанной границы — P1. CI capability manifest разделяет эти проверки: отсутствующий P1 механизм в MVP не маркируется как успешно протестированный.

## 14.1. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-OPS-001 | Организовать strict TypeScript pnpm monorepo с независимыми publisher, reader, dashboard и demo apps | P0 | Чистый checkout и build |
| REQ-OPS-002 | На M0 закрепить точные версии runtime/toolchain/dependencies/images/setup и сохранить compatibility manifest | P0 | Lockfile/digest audit и повторная сборка |
| REQ-OPS-003 | Предоставить документированные scripts §14.3, единые exit codes и machine-readable вывод | P0 | CLI smoke и bad-argument tests |
| REQ-OPS-004 | Валидировать всю конфигурацию до допуска runtime к публикации или применению | P0 | Отсутствующие/ошибочные параметры, secret leak test |
| REQ-OPS-005 | Разделить local-demo, CI, local-full, testnet и prod-like profiles без неявного fallback | P0 | Запуск несовместимой комбинации flags |
| REQ-OPS-006 | Запуск Compose зависит от health/schema readiness, а не только container started | P0 | Медленный PostgreSQL, отсутствующий bucket, schema mismatch |
| REQ-OPS-007 | Liveness не зависит от RPC; readiness отражает возможность безопасной работы конкретной роли | P0 | Outage каждого dependency |
| REQ-OPS-008 | При shutdown сохранить jobs/leases и дать завершиться локальному commit; не объявлять signed tx отмененной | P0 | SIGTERM/SIGKILL в критических фазах |
| REQ-OPS-009 | Миграции выполнять отдельным owner и проверять upgrade с предыдущей поддерживаемой схемы | P0 | Migration integration suite |
| REQ-OPS-010 | CI проверяет types/lint/unit/contracts/integration/golden vectors и запрещает secrets в fork jobs | P0 | Required checks и workflow permissions |
| REQ-OPS-011 | Перед R1 выполнить real blob retrieval, crash/reorg/recovery и UI E2E на закрепленных environments | P1 | Полный evidence bundle |
| REQ-OPS-012 | Unknown fork/client capability блокирует соответствующую transport path до повторной квалификации | P0 | Unsupported-fork и unavailable-adapter fixtures |
| REQ-OPS-013 | Release manifest связывает source commit, images, schema, contract, config и test evidence | P0 | Проверка содержимого release bundle |
| REQ-OPS-014 | Экспортировать ограниченные по cardinality metrics и очищенные structured logs | P0 | Label budget test и secret redaction |
| REQ-OPS-015 | Настроить alerts на finality conflict, unresolved nonce, GAP, archive и backup failures | P1 | Инъекции отказов и проверка срабатывания |
| REQ-OPS-016 | Не удалять events/signatures/occurrences/policy history автоматически в R1 | P0 | Retention job dry-run и protected-range test |
| REQ-OPS-017 | Хранить raw blobs минимум 90 суток и сохранять recovery/experiment ranges до явного export/operator action | P0 | Проверка archive inventory и deletion plan |
| REQ-OPS-018 | Создавать согласованные recovery bundles PostgreSQL/SQLite/config/archive inventory и независимую копию | P1 | Restore в чистое окружение |
| REQ-OPS-019 | Отдельно измерить crash RTO/RPO и backup DR RTO/RPO по принятой модели | P1 | Протокол двух разных учений |
| REQ-OPS-020 | Привязать operations к actor/reason/scope/revision, dry-run и durable operationId | P0 | Повтор, race и timeout CLI/API |
| REQ-OPS-021 | Операционные scripts не меняют исходные protocol bytes, не обходят validation и не выполняют SKIP consumer cursor | P0 | Ревизия команд и negative tests |
| REQ-OPS-022 | Ограничить CPU/RAM, workers, connections, retries и backlog; измерять saturation | P0 | Нагрузочная приемка reference host |
| REQ-OPS-023 | Продвижение release и rollback выполняются по §14.7 с reconcile before resume | P1 | Репетиция обновления и возврата |
| REQ-OPS-024 | Версии benchmark artifacts и raw evidence закреплять checksum; incomplete run сохранять как incomplete | P1 | Export verification и оборванный run |
| REQ-OPS-025 | На M0 документировать точный способ full blob retrieval для выбранного active fork и проверять его повторно при обновлении | P0 | Full roundtrip на реальном EL+CL/testnet |

## 14.2. Репозиторий и воспроизводимость

Проект должен содержать `apps/publisher`, `apps/reader`, `apps/dashboard`, `apps/demo-producer`, `apps/demo-consumer`, `apps/benchmark-runner`; общие `packages/protocol`, `packages/codec`, `packages/crypto`, `packages/sdk`, `packages/scheduler`, `packages/archive`, `packages/observability`, DB migrations; Solidity workspace `contracts`; `infra`; fixtures и docs. Точная декомпозиция пакетов может уточняться ADR, но dependency direction не позволяет reader импортировать publisher persistence или UI импортировать signer.

Node LTS, pnpm, TypeScript, Solidity compiler, Foundry, viem, c-kzg и binding, PostgreSQL, SQLite library, Next.js/React, MinIO и Docker images закрепляются на M0. В release нет `latest`, плавающих git branches и непроверенных installation scripts. `packageManager`, runtime version file, lockfile и image digests входят в commit. Native c-kzg собирается/проверяется для поддерживаемой CPU architecture; установка на другой architecture не считается автоматически квалифицированной.

Сохраняются protocol golden vectors и exact bytes файлов schemas. `schemaId = keccak256(exact schema file bytes)`; formatter не переписывает утвержденный schema artifact без новой версии. `protocolVersion`, `codecVersion`, API version, DB migration number, policyVersion и release semver — разные версии; увеличение одной не означает молчаливую смену остальных.

## 14.3. Контракт команд разработки

Все перечисленные scripts подлежат реализации. Команды не должны требовать ручного редактирования внутренней БД. Основной путь нового разработчика:

```bash
pnpm install --frozen-lockfile
pnpm doctor -- --profile local-demo
pnpm config:validate -- --profile local-demo
pnpm infra:up -- --profile local-demo
pnpm db:migrate -- --profile local-demo
pnpm dev -- --profile local-demo
pnpm demo:run -- --scenario happy-path
```

| Script | Обязательное назначение |
|---|---|
| `pnpm doctor` | Проверить runtime/toolchain, native binding, setup checksum, свободное место, порты, профили; не печатать secrets |
| `pnpm config:validate` | Schema validation, cross-field limits, manifest/code/chain compatibility; sanitized effective config + hash |
| `pnpm infra:up` / `infra:down` | Управлять выбранным Compose profile; `down` сохраняет volumes, удаление — отдельная явная команда |
| `pnpm db:migrate` | Migration owner, lock, preflight, version check и audit результата |
| `pnpm lint` / `typecheck` / `build` | Детерминированные static gates и сборка всех apps/packages |
| `pnpm test:unit` / `test:contracts` | Unit/property и Foundry suites, включая boundary values |
| `pnpm test:integration` / `test:e2e` / `test:fault` | Интеграции, browser flows и fault injection по test strategy |
| `pnpm protocol:vectors` | Сверка encoder/decoder/hash/signature/KZG vectors между реализациями |
| `pnpm bench -- <subcommand>` | Dry-run/run/report/verify для immutable benchmark manifest |
| `pnpm ops -- <subcommand>` | Диагностика и контролируемые recovery операции из runbooks |
| `pnpm release:verify` | Проверить pins, digests, migrations, capabilities, evidence и отсутствие незаполненных mandatory полей |

CLI принимает `--profile`, `--config`, `--json`; выбор environment не выводится из имени shell user. Exit codes: 0 — команда успешно завершилась; 2 — неверные аргументы/config; 3 — отсутствует authorization; 4 — dependency unavailable; 5 — failed precondition/revision; 6 — verification failed; 7 — действие поставлено в очередь, результат еще не установлен, если caller явно запросил nonblocking mode. Для automation предпочтителен JSON с `state`, `operationId`, `retryable`, `requestId`; одно exit=0 у `--wait` означает конечный успех операции, а не только HTTP 202.

Mutating `ops` команды сначала имеют `--dry-run`; применение — `--apply --reason ... --expected-revision ...`. Command digest и scope возвращаются preview; реальное применение отклоняется, если prerequisites изменились. Secrets передаются файлом/stdin, не command-line аргументом. Прямые SQL исправления state через CLI не допускаются.

## 14.4. Конфигурация и секреты

Source of truth — versioned configuration с JSON schema и sanitized hash. Environment variables выбирают путь/config profile и secret files; они не являются неучтенным способом переопределить protocol limits. Effective configuration сохраняется без секретов при старте и включается в research manifest.

| Параметр / группа | Обязательность | Правило |
|---|---|---|
| `BB_ENV`, `BB_CONFIG_FILE` | Все apps | Явный profile и читаемый config; unknown fields запрещены |
| chainId, registry, deploymentBlock, codeHash | Chain apps | Один выбранный context, exact normalized values |
| producerManifestPath/hash, schema manifest | Producer/publisher/reader | Immutable revision, разрешенные epochs и exact schema bytes |
| fork/client capability manifest | Publisher/reader/bench | Версии, activation context, tested adapters и evidence |
| `BB_PUBLISHER_DB_URL_FILE` | Publisher | Только publisher runtime role |
| `BB_READER_DB_URL_FILE` | Reader | Только reader runtime role; publisher URL отсутствует |
| `BB_CONTROL_DB_URL_FILE` | Control/BFF | Scoped control role; migration owner отдельно |
| `BB_PRODUCER_KEY_FILE` | Producer signer | Private key только в нужном процессе, ожидаемый address проверяется |
| `BB_PUBLISHER_KEY_FILE` | Publisher signer | Отдельный EOA; funds/caps и nonce ledger проверяются |
| `BB_FALLBACK_KEY_FILE`, fallback expected address | Producer CLI при разрешенном direct fallback | Отдельно от producer Event key и publisher EOA; отсутствие/несовпадение блокирует fallback, но не подменяет ключ |
| RPC endpoint secret files | Chain apps | Credentials скрыты; configured host allowlist, timeouts, trusted canonicality source |
| archive endpoint/bucket/prefix | Publisher/reader | Один namespace; writer/read/backup credentials раздельны |
| archive access/secret key files | Archive adapter | Не включать в effective config hash как открытые значения |
| KZG setup path/checksum | Blob apps | Public pinned artifact, readonly mount |
| UI public origin, TLS/trusted proxy list | Dashboard/API | Exact origin; доверенные proxy заданы явно |
| local auth exception flag | Только local-demo | Default=false; loopback only; prod-like startup error |
| scheduler, quotas, retry, retention | Server config | Defaults baseline; изменения через versioned policy в разрешенных границах |
| SQLite paths | Demo producer/consumer | Отдельные локальные volumes, WAL durability settings |

В конфигурации нет реальных секретов; examples содержат placeholders. Secret files имеют ограниченные filesystem permissions и read-only mounts. `.env` с секретом не включается в git, support bundle или benchmark export. Ошибка конфигурации перечисляет имя проблемного параметра, но не его secret value.

Fallback runtime хранит отдельный nonce ledger в producer SQLite: account/context, next reservation, attempt family, exact signed bytes/hash, immutable transport payload, fee generations, receipt/finality, upper reservation и reconciliation state. Запись durable до RPC send; потеря publisher API не является основанием сбросить fallback nonce. По account допускается один unresolved broadcast; следующий nonce возможен после canonical mined receipt любого status и при доступном budget. Предыдущие upper reservations сохраняются до finalized receipt. Fallback ledger входит в backup producer и startup reconciliation; transient CLI без persistent state не допускается для реальной отправки.

### Профили

| Профиль | Допустимые chain adapters | Хранилище / цель | Ограничения |
|---|---|---|---|
| local-demo | Явно fixture либо квалифицированный local chain | PostgreSQL, SQLite, MinIO; показ workflow | Fixture banner, результаты не research evidence сети |
| ci | Deterministic fixtures и test containers | Эфемерные volumes | Нет production/testnet secrets; real chain checks отдельным job |
| local-full | Закрепленная совместимая EL+CL связка | Полный blob roundtrip и reorg/crash tests | Один execution dev node сам по себе не доказывает blob retrieval |
| testnet | Explicit selected network и tested retriever | Проверка integration и actual receipts | Funds cap, rate limits, network variability в отчете |
| prod-like | Тот же release с auth/TLS/backup/secrets | Репетиция эксплуатации R1 | Не означает обещание промышленного SLA |
| course-demo | Квалифицированный devnet/testnet с явной маркировкой | PG/SQLite + общая PostgreSQL, HTTPS UI на двух устройствах; server+DB на A и клиент B допустимы, hosted provider опционален | Все обязательные R1 функции; доказательства и exact release; recording не заменяет live demo |

## 14.5. Docker, запуск и остановка

Compose содержит PostgreSQL, MinIO, одноразовый migration job, приложения и опциональные EL+CL/metrics profiles. БД и object storage используют named persistent volumes. Containers запускаются без root, с readonly root filesystem где возможно, ограниченными writable mounts и CPU/RAM/pid limits. Наружу по умолчанию выставлен только dashboard/API loopback port; debug, DB, MinIO admin и metrics не открываются публично.

Порядок: хранилища достигают health → migration owner применяет совместимую схему → init job проверяет bucket/permissions → chain capabilities/config проходят проверку → reader и publisher стартуют с worker gates → dashboard/producer/consumer получают readiness. `depends_on` без health не гарантирует готовность зависимого сервиса; Compose требует явной проверки ready condition. [Источник: Docker startup order](https://docs.docker.com/compose/how-tos/startup-order/).

Liveness `/health/live` отвечает 200 при работающем event loop и не вызывает RPC/БД. Readiness `/health/ready` возвращает 200 только если сервис может безопасно выполнять свою основную роль, иначе 503 с bounded reason codes; детали доступны authenticated status endpoint. Для publisher обязательны совместимая БД/config/signer и reconciled nonce state; для reader — БД, проверенный context и доступный проверенный путь чтения; для consumer — локальная БД и разрешенная subscription/config. Archive outage переводит соответствующую операцию в degraded/unready без фиктивного AVAILABLE.

Read-only diagnostic APIs могут оставаться доступны при readiness=false; admission, dispatch и consumer commit имеют отдельные gates. Paused dispatch — явное operational state, а не причина бесконечно перезапускать контейнер. БД недоступна — нельзя вернуть durable accepted=202. Отказ RPC не вызывает liveness restart storm.

SIGTERM: прекратить новые admissions/jobs; завершить локальную транзакцию; сохранить состояние attempt; прекратить lease renewal; закрыть соединения. Grace period первоначально 30 секунд и проверяется fault suite. После SIGKILL рестарт восстанавливает committed state, reconcile выполняется до новых nonce assignments. Signed payload не удаляется при истечении lease.

Reference host: 4 vCPU, 8 GiB RAM, SSD. Connection pools и worker queues bounded; стартовая суммарная граница PostgreSQL connections приложений — 40, максимум publisher/reader по 10, control 5, остальное reserve/tools. Конкретные memory limits фиксируются после M0 profiling; release без записанного суммарного memory budget запрещен. Нельзя лечить перегрузку отключением fsync или загрузкой всех payload очереди в RAM.

## 14.6. Fork и capability matrix

Для каждого разрешенного deployment заполнить нижеописанную матрицу фактическими проверенными значениями. В ТЗ намеренно нет вымышленных номеров «последних» clients. Незаполненные поля допустимы до M0, но блокируют publication и R1 acceptance.

| Проверяемая capability | Что закрепить | Тест допуска |
|---|---|---|
| Execution context | chainId, genesis, active/scheduled fork, EL version/digest | Chain identity и known transaction receipt |
| Blob submission | type/encoding, gas/fee params, supported RPC route | Реальная signed blob transaction, receipt/log |
| Full blob retrieval | CL/retriever version, endpoint/adapter, source limitations | Получить полный blob, KZG, versioned hash, bytes roundtrip |
| PeerDAS path, если действует | Какие cells/columns доступны и как реконструируются/проверяются | Недостаточные cells → UNAVAILABLE; достаточные → полный проверенный blob |
| Calldata costs/caps | Active gas accounting, tx/block limits, estimateGas behavior | Feasible и infeasible batches, actual receipt accounting |
| Finality | Источник finalized block, lag semantics, trusted boundary | Finality и nonfinal reorg fixture |
| History | Earliest scan block, log range limits, archive retention | Retrieval старейшего заявленного recovery sample |
| KZG | Setup checksum, c-kzg/binding versions, CPU architecture | Positive/negative vectors |

После PeerDAS нельзя предполагать, что любой beacon endpoint хранит полный blob: действующий Fulu P2P specification вводит data columns и соответствующие процедуры. Способ сборки полного blob должен быть доказан тестом выбранного adapter, а не названием клиента. [Источник: Consensus Specs Fulu P2P](https://ethereum.github.io/consensus-specs/specs/fulu/p2p-interface/).

Неизвестный fork не заменяется последними известными fee constants. Отключение blob path допускает calldata только если config явно разрешает это и текущая estimate/cap проверка успешна. Нельзя сообщать successful blob benchmark при фактическом calldata fallback. R1 reader поддерживает direct transaction to registry; internal-call occurrence фиксируется как `UNSUPPORTED_INTERNAL_CALL`, trace RPC integration не предполагается.

## 14.7. CI, миграции и выпуск

Pull request gates: format/lint/typecheck, unit/property, protocol vectors, Foundry, API/schema contract tests, migrations на пустой и предыдущей поддерживаемой БД, integration с PostgreSQL/MinIO/SQLite, secret/dependency scans. Browser E2E проверяет критические состояния, fault suite — crash windows и unknown send. Дорогой full EL+CL roundtrip выполняется на контролируемом CI runner и перед release; ordinary PR fixtures не подменяют этот gate.

GitHub Actions закрепляются full commit SHA, job permissions минимальны. Fork PR выполняется без secrets и publishing rights. Нельзя запускать untrusted checkout с production credentials через привилегированный event. Release job принимает только commit, прошедший gates, и формирует checksum manifest. [Источник: GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use).

Миграции append-only и имеют checksum. Runtime role не выполняет DDL. Проверить schema version до старта workers; несовместимый binary завершает startup с понятной ошибкой. Upgrade rehearsal включает queued events, UNKNOWN attempts, active leases, partially available batches, policy history и consumer cursors. Не изменять eventId, подписанные bytes или смысл cursor миграцией. Индексы и backfills ограничивают блокировки и имеют progress/restartability.

Выпуск: остановить новые benchmark runs → dry-run backup/update plan → pause intake/dispatch и consumer effects → snapshot → migrate → развернуть pinned images → config/capabilities/vector smoke → read-only reconcile → проверить backlog/cursors → resume в установленном порядке. Окно и итог отражаются в audit. До pause уже подписанные transactions могут включиться; snapshot сохраняет их raw bytes/nonce.

Rollback к предыдущему binary допустим лишь при доказанной обратной совместимости schema. Иначе используется forward fix либо restore rehearsal в изолированной среде; production DB не откатывается поверх уже выполненных внешних эффектов. После любого restore сначала reconcile chain transactions и consumer durable state, затем разрешить новые записи.

Release bundle содержит commit, tag, package lock checksum, images/digests, protocol/codec/API/schema versions, ABI+deployed bytecode+deployment receipt, configuration/manifest hashes, KZG setup checksum, capability matrix, migration log, SBOM/dependency report, tests и benchmark evidence с условиями. Нельзя включать реальные private keys или database credentials.

## 14.8. Наблюдаемость

Metrics имеют prefix `blobbus_`, базовые units seconds/bytes, counters `_total`, buckets с документированными границами. Labels ограничены конечными enum: service, transport, service_class, state, reason_code, outcome и зарегистрированный environment. EventId, txHash, address, streamId, произвольный appId, URL, exception text и requestId запрещены в labels; они остаются в scoped logs/traces. Prometheus предупреждает о высокой cardinality labels и рекомендует единую величину/единицу в metric. [Источник: Prometheus naming](https://prometheus.io/docs/practices/naming/).

| Метрика | Тип / содержание |
|---|---|
| `blobbus_admission_total` | Counter accepted/duplicate/rejected по bounded reason |
| `blobbus_admission_duration_seconds` | Histogram до durable response; dependency exclusions отмечены отдельно |
| `blobbus_queue_events`, `blobbus_queue_bytes` | Gauge backlog; без per-event labels |
| `blobbus_oldest_accepted_age_seconds` | Gauge по service class |
| `blobbus_scheduler_tick_seconds` | Histogram; scanned/candidate count отдельно |
| `blobbus_attempts_total`, `blobbus_unknown_attempts` | Counter transitions и gauge unresolved |
| `blobbus_dispatch_delay_seconds` | Histogram от acceptedAt; producer create delay отдельно |
| `blobbus_deadline_miss_total` | Counter с documented eligible denominator |
| `blobbus_chain_scan_lag_blocks`, `blobbus_finality_lag_seconds` | Gauge относительно закрепленного источника |
| `blobbus_archive_fetch_total`, `blobbus_archive_fetch_seconds` | Outcome/corrupt/unavailable и duration |
| `blobbus_blocked_lanes`, `blobbus_delivery_retry_total`, `blobbus_dlq_events` | Consumer recovery indicators |
| `blobbus_rpc_errors_total`, `blobbus_fee_quote_age_heads` | Bounded RPC method/reason и свежесть |
| `blobbus_backup_age_seconds`, `blobbus_restore_verify_total` | Возраст последнего verified bundle и результаты учений |
| `blobbus_process_saturation_ratio` | CPU/worker/db-pool saturation с конечным resource enum |

Точный финансовый учет — integer wei в БД/exports; floating-point monitoring не является бухгалтерским источником. Trace spans связывают admission, scheduling, attempt, retrieval и delivery по identifiers; sampling не удаляет обязательный audit. Readiness, finality alarm и conflict evidence всегда регистрируются независимо от sampling.

Alerts: finality contradiction — немедленный critical/HALT; новый CONFLICT — critical lane stop; UNKNOWN дольше 120 секунд — investigation; fee quote старше двух observed heads — stale; scan не продвигается три наблюдаемых heads — warning; CORRUPT — immediate warning; последний verified backup старше 24 часов — critical DR target violation. Пороги являются начальными настройками проекта, а не network guarantees; quiet network не интерпретируется как три пропущенных блока без наблюдений.

## 14.9. Retention и backup

Events, signatures, occurrences, checkpoints и policy/audit history не очищаются автоматически в R1. Raw blobs минимум 90 суток. Диапазоны, необходимые для полного восстановления или исследования, имеют explicit hold до подтвержденного export и отдельной команды оператора. S3 lifecycle по одной дате не должен удалить последнюю копию protected range. Перед удалением требуется dry-run inventory: объект, причина, surviving copy, protected references и integrity result.

Backup включает publisher/reader/control PostgreSQL schemas, SQLite producer и consumer, configuration/manifests/schemas, deployment metadata, archive inventory/checksums и независимую копию соответствующих raw bytes. Секреты восстанавливаются отдельным защищенным способом, не включаются открыто в bundle. Initial schedule — каждые 12 часов; цель DR RPO≤24h проверяется возрастом последнего восстановленного bundle, не фактом запуска cron.

Для R1 допустим согласованный logical backup с коротким operational barrier: остановить новые локальные изменения, дождаться commit, записать high-water marks и снять PostgreSQL/SQLite snapshots. In-flight signed transactions остаются в manifest для reconciliation. Архивные objects копируются с проверкой hashes; bundle объявляется complete только после проверки всего защищенного диапазона. Поврежденный либо неполный bundle не обновляет `lastVerifiedBackup`.

SQLite backup должен применять Online Backup API либо другой документированно согласованный способ; простое копирование активного `.db` без WAL небезопасно как универсальная процедура. WAL требует локальной файловой системы общей для участвующих процессов; demo volumes не размещаются на произвольном network filesystem. [Источники: SQLite Backup API](https://sqlite.org/backup.html), [SQLite WAL](https://sqlite.org/wal.html).

Если оператор внедряет PostgreSQL PITR, нужны согласованная base backup и непрерывная последовательность WAL; `pg_dump` сам по себе не становится base backup для WAL replay. Этот вариант оформляется отдельным run profile и restore test. [Источник: PostgreSQL continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html).

Начальная retention backups: 14 ежедневных и 4 еженедельных verified bundles с отдельным export для release evidence; никакой такой rotation не удаляет единственную raw archive копию. Backup расположен в другом failure domain, чем рабочий volume. R1 требует полного восстановления в чистое окружение, проверки manifests, события до checkpoint, отсутствия двойного business effect и измерения DR RTO≤4h. Crash restart≤60s/RPO=0 для committed local DB — отдельный тест при исправном диске/БД, не замена DR учению. [Результаты перезапуска четырёх процессов и порядок воспроизведения](../infra/evidence/service-restart.md).

## 14.10. Cloud и учебная поставка

Новые параметры и роли: [24.7](24_LOCAL_CRUD_AND_CLOUD.md), отдельные migration ledgers, backups и runbooks RB-13/RB-14. К существующему scripts contract добавить `pnpm db:migrate:cloud`, `pnpm cloud:provision`, `pnpm test:app`, `pnpm test:cloud`, `pnpm course:check`, `pnpm docs:build`, `pnpm docs:check`. Это задания на будущие scripts, не команды уже поставленного monorepo. Dry-run provisioning не меняет данные; реальные credentials вводятся через secrets. Course readiness проверяет UI/local CRUD/cloud/UML/evidence, но не маркирует защиту состоявшейся.

Cloud SQL qualification подтверждает runtime grants/RLS, TLS certificate verification, pool cleanup, connection cap и отдельный restore. Снимок provider version/region/plan без secrets включается в deployment manifest; фактические ограничения тарифа проверяются при setup. Никакой плавающий provider SLA не копируется как обещание проекта.

Структура будущих учебных артефактов: `coursework/report/source`, `coursework/report/report.docx`, `coursework/report/report.pdf`, `coursework/diagrams`, `coursework/screenshots`, `coursework/presentation`, `coursework/demo`, `coursework/evidence`. Manifest связывает их с code commit, configuration, run IDs и hashes. Экспорт в DOCX/PDF проверяется после rendering: autoTOC, страницы, поля, подписи, читаемость diagram/screenshots, отсутствие обрезаний. `AGENTS.md` сохраняется в корне репозитория; копия в самостоятельной поставке совпадает побайтово с архивной.
