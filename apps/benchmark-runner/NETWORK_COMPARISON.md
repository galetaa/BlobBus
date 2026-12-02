# Приватное сопоставление B0–B7 в локальной EL/CL сети

Реализация REQ-BENCH-003 использует настоящие publisher admission, codec/KZG, gas estimation, долговременные nonce/reservations, подпись транзакций и независимый reader. Она вызывается отдельным CLI. Обычная публичная политика приложения остаётся `blobbus_v1`; включение comparator требует операторского pinned profile и изолированного одноразового контекста.

Этот документ описывает исполняемый механизм. Наличие кода, preflight, HTTP fixtures и PG tests не означает, что измерительная EL/CL или testnet кампания состоялась.

## Граница изоляции

Каждая строка `fork/scenario/seed/preset` получает заранее подготовленные независимые publisher/reader DB, payer, Registry/application и EL+CL snapshot. Входы, бюджеты и ограничения совпадают у пар. `PreparedComparisonFactory.open` подключается к уже подготовленному стенду. Он **не восстанавливает snapshot и не очищает БД при resume**. Восстановление одного и того же snapshot — отдельный этап подготовки disposable stacks до запуска.

CLI принимает только `LOCAL_DISPOSABLE_RESEARCH`, loopback службы и PostgreSQL. Mainnet запрещён. Аккаунт, позволяющий реальную оплату, должен быть выделен этому эксперименту и иметь enforceable hard budget. User keys не создаются и не копируются. Генератор использует только явно публичные детерминированные fixture keys, привязанные к отдельному application.

В профиле worker обязательны:

```json
{
  "version": "bb1-network-comparator-v1",
  "scope": "LOCAL_DISPOSABLE_RESEARCH",
  "source": "LOCAL_EL_CL",
  "isolated": true,
  "disposable": true,
  "allowSpend": true,
  "runId": "PREPARATION_UUID",
  "preset": "calldata_immediate_v1",
  "chainId": "31337",
  "genesisHash": "PINNED_EL_GENESIS_HASH",
  "manifestDigest": "APPLICATION_FILE_SHA256",
  "policyDigest": "OBSERVED_ADMISSION_POLICY_SHA256",
  "runtimeSha256": "NETWORK_RUNTIME_SHA256",
  "payer": "DEDICATED_PAYER_ADDRESS",
  "timeoutMs": 60000,
  "fillBasisPoints": 7500,
  "b6PrefixBytes": 32768
}
```

Placeholder strings следует заменить реальными значениями; пример не является готовым разрешением на запуск. Worker читает профиль через:

```sh
BB_RESEARCH_COMPARATOR_ENABLE=local-disposable-only
BB_RESEARCH_COMPARATOR_FILE=/absolute/path/profile.json
BB_RESEARCH_COMPARATOR_SHA256=EXACT_FILE_SHA256
```

При первом tick профиль привязывается к context под sender lease и DB fence. Обычный worker после этой привязки не может обслуживать research context. Смена profile, preset, runtime, payer или контекста отклоняется. В `batches.decision.algorithm` сохраняется фактический B0–B7; `researchComparison` содержит pin и IDs/байты решения. Public policy редактор не разрешает выбрать произвольный baseline.

B0–B4 используют общий baseline packer, B5 — производственный EDF/DRR без EWMA cost wait, B6 — frozen adaptive prefix score с persisted state, B7 — производственное адаптивное решение. Все варианты проходят один `loadQueuePlan → estimateRegistryBatch → DispatchStore.prepare → sign/send` путь. B0/B1 требуют calldata; B2/B3/B6 — blob. Подписи, KZG, ограничения BB-1, nonce fencing и reserve-before-broadcast остаются общими. Metadata prefix одной lane содержит до 256 records; первая delayed или non-QUEUED запись закрывает prefix, так что более поздний потомок не перескакивает через неё. Окончательный размер ограничивается точным ABI cap.

## Сборка, входы и матрица

Сначала соберите весь workspace. Full network fingerprint включает compiled publisher, reader, dashboard observer/driver, benchmark, SDK, chain/config/protocol/scheduler/db/archive/observability, SQL migrations, Node и lockfile. Он отличается от simulation-only fingerprint.

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/dashboard/dist/benchmark-network-comparison-cli.js identity > network-runtime.json
node apps/dashboard/dist/benchmark-network-comparison-cli.js matrix > network-matrix-template.json
```

Нормативная матрица этого execution protocol: seeds 2001–2005 для W1-1, W2-20-256 и W4-20-1, seed 2001 для W6-duplicates-1, W6-duplicates-10 и W7-outages; восемь политик на ячейку. Всего 18 ячеек и 144 arms на поддерживаемом `electra` profile. Другой объявленный subset остаётся `DECLARED_NETWORK_SLICE`; удаление arm из уже созданного плана обнаруживается при регенерации матрицы.

Подготовьте один и тот же signed workload для всех восьми arms ячейки:

```sh
node apps/dashboard/dist/benchmark-network-comparison-cli.js workload \
  W6-duplicates-1 2001 31337 0xREGISTRY_ADDRESS \
  /srv/blobbus-study/w6-input --local-disposable
```

Команда сохраняет `application.json`, exact schema bytes, `workload.json`, происхождение и `SHA256SUMS`. Она не публикует транзакции. Генератор повторяет исходный frozen cohort, сохраняет offers, duplicates, invalid signatures, конфликты и withholding, затем меняет только domain и соответствующие event IDs/подписи/previous IDs. В provenance записан SHA исходных offered rows. Driver заново строит эти bytes и сравнивает их с workload pin и application digest перед исполнением.

В `cells.json` каждая строка имеет `scenario`, `seed`, `fork: "electra"`, `workloadSha256`, `resourcesSha256` и `resetSnapshotSha256`. Resources hash вычисляется функцией `observedResources` по живым admission policy и enforced/deployment budget. Отдельно зафиксируйте одинаковые reader/archive policy, образы EL/CL и процедуру восстановления snapshot: один объявленный hash не доказывает правильность внешней подготовки.

```sh
node apps/dashboard/dist/benchmark-network-comparison-cli.js plan \
  /srv/blobbus-study/cells.json NETWORK_RUNTIME_SHA256 /srv/blobbus-study/network-plan.json
```

Возвращаются canonical `planSha256` и SHA точного файла. Они различаются из-за завершающего перевода строки; используйте pin нужного типа.

## Конфигурация подготовленных стеков

`bb1-network-comparison-config-v1` содержит `scope: "LOCAL_DISPOSABLE_RESEARCH"` и массив `stacks`. Для каждого `rowId` требуются absolute operator file paths и pins:

| Поле | Назначение |
|---|---|
| `applicationFile`, `applicationSha256`, `schemaDirectory` | Точные application/schema входы |
| `environment` | Обычный typed network environment: independent publisher/reader origins, credential files, pinned deployment, EL/CL files, dedicated payer, budgets, workload file |
| `contextId`, `profileSha256`, `resetSnapshotSha256` | Подготовленный DB context и привязки |
| `actorId`, `sessionFile` | Существующая разрешённая control session; её содержимое не попадает в отчёт |
| `publisherDatabaseUrlFile` | Ограниченное локальное подключение для read-only проверки решений, membership и sender observations |
| `workloadId` | ID проверенного workload в environment |
| `faultConfigurationFile`, `faultConfigurationSha256` | Обязательны для W7; отдельный pinned disposable fault controller |

Environment требует `drainTimeoutMs: 600000`; workload — 120000 ms warmup и 1920000 ms generation horizon. Ни restart, ни terminal `UNRESOLVED` не создают новое окно наблюдения. `prepared-context.json` и initial inspection связывают arm с первоначальной конфигурацией. Фактические начальные nonce/head сохраняются атомарно с run после окончательного idle inspection и берутся для результата из journal; ранний preflight snapshot не подменяет эту границу. При resume начальные nonce/head не заменяются новыми значениями.

```sh
node apps/dashboard/dist/benchmark-network-comparison-cli.js run \
  /srv/blobbus-study/network-plan.json PLAN_SHA256 \
  /srv/blobbus-study/stacks.json EXACT_STACKS_FILE_SHA256 \
  /srv/blobbus-study/network-results --allow-spend
```

Запуск требует всех реальных возможностей стека. Отсутствующая конфигурация сохраняется как `BLOCKED`, а не выдаётся за network result. Не запускайте его на существующем рабочем payer/context. Повтор той же команды проверяет готовые receipts и продолжает только незавершённые arms.

## Длительные прогоны

Приватный runner использует нормализованный SQLite journal: immutable input rows, отдельные admission outcomes, receipts и bounded observation checkpoint. Preflight проверяет подпись и singleton feasibility каждого события через `prepareEvent`, сохраняя progress; до окончательной проверки idle sender публикация не начинается. Перед долгим start sweep driver сохраняет `start-command.json`: точные body, review, actor, row и idempotency key с checksum. После crash до создания run повтор использует эту же команду и durable start cursor. Истёкший review, чей start ещё не начался, отклоняется как `STALE_DRY_RUN`; старый command file не перезаписывается автоматически.

Incremental adapter сканирует только новые блоки, сохраняет границу EL+CL finality и короткую каноническую незавершённую ветку. При nonfinal reorg он находит общий блок и возвращает конкретный `orphanedFromBlock`; journal атомарно маркирует старые occurrences и применяет новые receipts вместе с checkpoint. Если nonfinal branch меняется между чтением блока и receipt, весь sample отбрасывается с `NETWORK_HEAD_CHANGED` и повторяется от прежнего durable cursor. Изменение уже подтверждённого finalized блока — ошибка. Ограничение старого UI adapter в 2048 receipts к этому пути не применяется.

Reader запрашивается страницами до 256 IDs с concurrency 8 и стабильным порядком результата. Финальность index-записи сопоставляется с реальной успешной canonical receipt и согласованным EL+CL anchor. Готовые finalized события не перечитываются каждый poll. Неполный обход, pending nonce, unknown admission, неосвобождённый reserve и расхождение sender ledger остаются `UNRESOLVED`. Полные массивы возвращаются при terminal export, а не после каждого изменения одной строки.

## W6: реальные неправильные входы

W6 передаёт в настоящий admission API неизменные frozen requests. Invalid signature сохраняет ожидаемый digest и нулевую недопустимую подпись. Duplicate повторяет ровно те же signed bytes. Authorized conflict содержит другую подлинную версию той же позиции. Withheld predecessor выпускается в исходный запланированный момент; retries последующих gap events не блокируют первую попытку нового входа. Максимальный payload имеет 8192 bytes.

Outcome хранит request-level попытки, последний ACCEPTED/DUPLICATE и счётчики конкретных failures; unique logical event counts считаются отдельно. Квалификация требует фактического предложения всех requests, ожидаемого отказа invalid signatures, наблюдаемого duplicate, сохранённого conflict evidence и exercised predecessor gap. Негативный или неполный W6 сохраняется в отчёте, включая все outcomes; он не выкидывается из серии.

## W7: управляемые настоящие отказы

Fault configuration версии `bb1-local-network-faults-v1` включает `scope`, `isolated: true`, `disposable: true`, `scenario: "W7-outages"`, chain/genesis/CL-root, файлы origin upstream EL/CL/archive, два loopback proxy ports и `reorg: { executable, executableSha256, args, timeoutMs }`. Origin допускает только loopback HTTP(S), без credentials/query. Execution file закреплён по SHA-256 и запускается без shell; по умолчанию timeout 60000 ms, максимум 90000 ms. Исходный archive HTTP request проходит с сохранёнными headers и body; credentials не журналируются.

Подключите publisher/reader и наблюдателя к одному EL proxy, archive clients — к archive proxy. EL URL environment дополнительно сверяется с controller origin. Если приложение обходит proxy, требуемых доказательств отказа не будет и W7 не квалифицируется.

| Интервал от начала run | Действие и независимое свидетельство |
|---|---|
| 240–300 s | EL proxy возвращает 503 до передачи upstream; сохраняются фактическая неуспешная попытка и последующее восстановление |
| 480–510 s | `eth_sendRawTransaction` передаётся upstream, после реального ответа соединение с caller закрывается; hash успешной отправки связывается с durable publisher `UNKNOWN` |
| 720–840 s | Archive proxy возвращает 503; нужны фактическое обращение и успешный ответ после окна |
| 960 s | Pinned local reorg command; подтверждается изменение блока глубины 1 выше finalized, сохранение родителя и прежнего finalized блока, согласование нового EL/CL anchor |

Команда reorg получает `BB_RESEARCH_CHAIN_ID`, `BB_RESEARCH_REORG_DEPTH=1`, `BB_RESEARCH_REORG_HEAD`, `BB_RESEARCH_REORG_HEAD_NUMBER`, `BB_RESEARCH_FINALIZED_HASH`, `BB_RESEARCH_SCOPE`. Её задача — реально организовать такой reorg в подготовленной EL+CL сети. Exit 0 не считается доказательством. Raw command output сохраняется только как digest.

`fault-evidence.sqlite` содержит исходную привязку runId/start и цепочку hashes наблюдений. Restart продолжает тот же clock. Пропущенное окно reorg не переносится на «сейчас», а становится `REORG_SCHEDULE_MISSED`. Тестовый clock явно помечается `TEST_CLOCK` и никогда не даёт `verified: true`. Факт lost reply дополнительно сопоставляется с фактическим tx hash и временем `UNKNOWN` в publisher. Недостаточные fault observations приводят к `OBSERVED_WITH_UNQUALIFIED_FAULTS`, а не исчезают из coverage.

## Независимый аудит и статистика

```sh
node apps/dashboard/dist/benchmark-network-comparison-cli.js audit \
  /srv/blobbus-study/network-results PLAN_SHA256
python3 -B apps/benchmark-runner/analysis/network_comparison.py \
  /srv/blobbus-study/network-results --plan-sha256 PLAN_SHA256
```

Audit driver не имеет publish capability. Он проверяет exact arm/result hashes, source/fork/runtime pins, полную матрицу, фактический algorithm каждого batch, membership каждого оплаченного tx и точную формулу `gasUsed × effectiveGasPrice + blobGasUsed × blobGasPrice`. Paid reverts и orphaned occurrences не теряются. Семантика receipt finality не заменяется временем подтверждения браузера.

Сопоставление стоимости требует settled результатов и одинаковых завершённых ID; `UNRESOLVED` оставляет разность стоимости неопределённой. Требуются не менее пяти независимых seeds для интервала; неполные и one-seed slices сохраняют raw pairs без CI. Bootstrap использует 10000 resamples, seed 73181 и точные дроби. Последовательные реальные сети не имеют одинаковых будущих fee snapshots, поэтому `causalFeeEffectClaim` остаётся false.

`independentApplicationObservation` и progress.applied остаются null: reader verification и наличие receipt не доказывают применение во внешнем business consumer. Тесты PG, loopback proxy и synthetic RPC fixtures проверяют код; завершённая локальная EL/CL серия и отдельная testnet квалификация требуют собственных реальных артефактов. Итоговый G7 не закрывается автоматически этой командой.
