# BlobBus: аудит планировщика и исследований, исправления и ТЗ для стенда

Дата проверки: 3 декабря 2026 года. Репозиторий: `BlobBus`, ветка `main`, исходный HEAD `ce36480c02c782b7158d0616b31c9a5eaa003796`. Проверка проведена на рабочем дереве с согласованными параллельными исправлениями; окончательный commit выпуска фиксирует интегратор.

Область этой записки: `packages/scheduler`, `apps/benchmark-runner`, аналитика исследовательских кампаний, относящиеся к ним G6/G7. Записка является источником для общего ТЗ стенда. Она не заменяет проверки delivery, cloud, security, backup и выпуска, которыми занимаются другие участники.

## 1. Итог аудита

1. В коде уже реализованы предусмотренные ТЗ lane prefix, EDF, weighted DRR по producer, normal reservation, точные размеры ABI, причинный EWMA и ограниченное ожидание. Обнаруженного пробела, требующего замены производственного алгоритма, в проверенной области нет.
2. Исследовательский runner уже содержит восемь preset, замороженные inputs, training/held-out разделение, selection до held-out, воспроизводимые журналы, отдельную проверку результатов и полную матрицу кампании. Наличие этих механизмов не означает, что полная измерительная программа выполнена.
3. Исправлены два подтверждённых дефекта анализа: ложная возможность показать экономию для одинаковых пустых завершённых когорт; отсутствие проверки, что сохранённое подтверждение replay относится именно к анализируемому `result.json`.
4. Целевые проверки новых исправлений и существующих scheduler/accounting invariants пройдены. Изменения замороженных входов и прежних результатов не требовались.
5. **G6 и G7 остаются открытыми.** G6 требует измерений на проверяемом reference host. G7 требует полной матрицы, реальной сопоставленной EL/CL серии, отдельной testnet qualification, калибровки и повтора независимым исполнителем.
6. Новый preflight полной simulation 3 декабря 2026 года подтвердил `BLOCKED_RESOURCE`: 5024 группы требуют по текущей оценке около 10.20 TB свободного места с replay и резервом; доступно около 11.89 GB. Исполнение полной кампании не начиналось.

Основания: `AGENTS.md` §§9–12,16; `SPEC_BASELINE.md`; `docs/05_SCHEDULER.md`; `docs/13_BENCHMARKS.md`; `docs/16_ACCEPTANCE.md`; `docs/17_IMPLEMENTATION_PLAN.md`; `docs/18_BACKLOG.md`; `docs/21_TRACEABILITY.md`; `apps/benchmark-runner/CAMPAIGNS.md`; `apps/benchmark-runner/NETWORK_COMPARISON.md`.

## 2. Исправленные дефекты

### R1-RESEARCH-01. Пустая завершённая когорта не допускает вывода об экономии

**Условие:** оба варианта оплатили reverted attempts, не доставили ни одного VALID FINALIZED события, имеют одинаковые hashes пустого множества completed IDs и закрытые денежные ledgers. До исправления общий `paired.contrast()` мог вернуть положительный `savingFraction` и `comparableSlo=true`. В полной campaign-обёртке уже существовал дополнительный guard, но standalone paired analysis и использующие его held-out публикации этого ограничения не получали.

**Изменение:** непустая завершённая когорта проверяется непосредственно в общем `contrast()`. Для пустой когорты не определяются `savingFraction` и `wholeRunFinalCostWeiAtEqualCoverage`, а `comparableSlo` становится `false`. Абсолютные расходы, coverage, misses и признаки settled/identity остаются видимыми. Дублированная проверка в campaign analysis удалена, чтобы разные пути анализа использовали одну семантику.

**Файлы:**

- `apps/benchmark-runner/analysis/paired.py`;
- `apps/benchmark-runner/analysis/campaign_analysis.py`;
- `apps/benchmark-runner/analysis/test_paired.py`.

**Связь с ТЗ:** REQ-BENCH-004, REQ-BENCH-007, REQ-SCH-016; BB-063, BB-065, BB-066; T-SCH-009 и критерии cost/coverage/censoring раздела 13.5. Это уточнение исполняемого анализа согласно существующим критериям, без изменения frozen design.

**Проверка:** новый тест сначала воспроизвёл `FAIL` на исходном коде. После исправления он проверяет сохранение paid costs и статистики отказов при запрете экономического вывода; существующий тест с непустой совпадающей когортой продолжает давать точную экономию 1/10. Исходный отрицательный лог сохранён как `research-paired-before.log`.

### R1-RESEARCH-02. Подтверждение replay связано с точными байтами результата

**Условие:** `checked_run()` сверял hashes файлов с разделом `artifacts` квитанции и наличие `verification.verified=true`, но не сверял `verification.resultSha256` с текущим `result.json`. При ошибочном переносе proof из другой попытки анализ мог принять внутренне несогласованную квитанцию.

**Изменение:** обязательна проверка `verification.resultSha256 == sha256(result.json)`. Отсутствующий или устаревший digest приводит к `replay result checksum mismatch`; последующие сравнения и отчёты не принимают такую запись. Сам runner уже выдаёт этот digest и проверяет его при первоначальном replay, поэтому корректные сохранённые квитанции сохраняют совместимость по формату.

**Файлы:**

- `apps/benchmark-runner/analysis/campaign_analysis.py`;
- `apps/benchmark-runner/analysis/test_campaign_integrity.py` (новый тест).

**Связь с ТЗ:** REQ-BENCH-005, REQ-BENCH-006, REQ-ARCH-008; BB-063, BB-066; T-SCH-011, requirement о reproducible inputs/results/replay в главе 13.

**Проверка:** тест создаёт настоящие временные manifest/result/receipt файлы и вызывает production checker. Согласованная запись проходит; stale digest и отсутствующий digest отклоняются. На исходном коде случай stale digest воспроизводил `FAIL`. Лог: `research-receipt-before.log`.

### Совместимость исследовательских материалов

Форматы protocol inputs и денежных/статистических выходов не изменены. Изменились bytes файлов анализа, входящих в identity кампании. Для нового исследования после интеграции нужен **новый каталог и новый plan pin на окончательной сборке**. Нельзя продолжить прежнюю pinned кампанию обновлённым analysis и представить её как тот же эксперимент. Прежние snapshots и отрицательные результаты остаются в прежних каталогах.

Текущие digests затронутой production-аналитики:

```text
5eab42ca03c1e46ddd515bffc08e5005124d3962eeb058ecaf02f2f7d3c0b1e5  analysis/paired.py
deae87b1f55389f47c5349a70b4ccecf27f6a50012584a9cfdf314e6f3e43166  analysis/campaign_analysis.py
```

## 3. Проверенное состояние обязательных механизмов

| Требования | Реализация и проверенное свойство | Предел вывода |
|---|---|---|
| REQ-SCH-001,002 | Deadline связан с durable admission; непрерывный lane prefix, urgent descendant не перескакивает predecessor | Unit/integration основания не являются измерением реального deadline SLO |
| REQ-SCH-003 | Расчёт точных marginal ABI bytes, cap и count, границы payload | Нужен отдельный 100000-row NFR run для wall-clock границ |
| REQ-SCH-004,005,011 | Producer DRR, normal reserve, bounded discovery/progress; stream splitting не увеличивает долю | 128 новых property cases подтверждают инвариант проверенных входов; не заменяют всю G7 fairness series |
| REQ-SCH-006 | Admission tokens и причина отказа общие для сравнений | Длительный overload/slow dependency run выполняется на стенде |
| REQ-SCH-007,014 | Причинный EWMA, warmup до cost WAIT, обработка stale quotes | Не доказывает экономическое преимущество на held-out матрице |
| REQ-SCH-008..010,015 | Точные fee/caps, reservation/debit, rollback compensation, неизменность подготовленного intent | Реальная paid receipt arithmetic дополнительно квалифицируется на EL/CL/testnet |
| REQ-SCH-013,016 | Общие limits/codecs, явно retained unknown/refused/censored, matched cohorts | Полная матрица ещё не выполнена |
| REQ-BENCH-001,002 | B0–B7, общий signed corpus, отсутствие доступа политики к будущим fees/offers | Нужны все объявленные seeds и workloads |
| REQ-BENCH-003 | Источники SIMULATED_EXOGENOUS, LOCAL_EL_CL, TESTNET раздельны; приватный B0–B7 network execution реализован | Новая полная живая серия не выполнена |
| REQ-BENCH-004 | Exact wei, paid reverts, unresolved reservations, coverage, censoring, fairness windows; исправлена пустая когорта | UNRESOLVED не даёт окончательной экономии |
| REQ-BENCH-005,006 | Immutable plans, fingerprints, replay receipts, training release, независимые seeds; исправлена связь proof/result | Требуется повтор другим исполнителем и новая окончательная campaign identity |
| REQ-BENCH-007,008 | Incomplete/negative outcomes сохраняются, NFR и research gates разделены | Полнота кода не закрывает G6/G7 |

Обязательные работы BB-060–066 присутствуют как исполняемые механизмы. BB-064 требует новой проверки модели на фактически заявляемом fork. BB-068/G7 остаётся qualification-blocked, пока нет полного набора стендовых доказательств.

## 4. Выполненные проверки

Среда: Node `v22.21.1`, pnpm `10.18.3`, Python 3; зависимости восстановлены по `pnpm-lock.yaml` интегратором, общая сборка выполнена перед целевыми Node tests. Команды ниже выполнялись из корня репозитория после добавления восстановленного toolchain в PATH.

| Команда | Результат | Evidence в `work/r1-2026-12-03/` |
|---|---|---|
| `python3 -B -m unittest discover -s apps/benchmark-runner/analysis -p 'test_*.py' -v` | 25/25 PASS | `research-analysis-tests.log` |
| `node --test packages/scheduler/test/*.test.mjs` | 12/12 PASS | `research-scheduler-tests.log` |
| `node packages/scheduler/test/stream-properties.mjs --seed bb-r1-research-20261203 --cases 128 --output /absolute/evidence/research-scheduler-properties.json` | 128/128 cases, 4505 selections per layout, PASS | `research-scheduler-properties.json`, `research-scheduler-properties-after.log` |
| `python3 -B -m unittest discover -s apps/benchmark-runner/test -p '*_test.py' -v` | 7/7 PASS | `research-campaign-tests.log` |
| `node --test apps/benchmark-runner/test/accounting.test.mjs apps/benchmark-runner/test/baselines.test.mjs apps/benchmark-runner/test/fairness.test.mjs apps/benchmark-runner/test/faults.test.mjs` | 19/19 PASS | `research-core-tests.log` |
| `sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS` | 11/11 immutable inputs OK | `research-frozen-inputs.log` |
| `git diff --check -- apps/benchmark-runner/analysis/paired.py apps/benchmark-runner/analysis/campaign_analysis.py apps/benchmark-runner/analysis/test_paired.py apps/benchmark-runner/analysis/test_campaign_integrity.py` | exit 0 | выполнено при подготовке записки |

Первый вызов property runner без обязательного `--output` был отклонён проверкой аргументов до исполнения cases (`research-scheduler-properties.log`). Исправленный вызов с явным output и 128 cases завершился успешно. Этот служебный отказ не представлен как дефект планировщика.

Новые unit tests проверяют анализ и binding квитанций. Node tests проверяют код алгоритмов и модельный runner. Никакая из этих проверок не обозначена как real EL/CL, testnet, reference host G6 или полная G7.

Неизменённый SHA-256 frozen index:

```text
2bd751f7cea941c00552dc7dca9aefc2534b433074de6ae897582304037d08b4
```

## 5. Свежий ресурсный preflight полной кампании

Создан отдельный диагностический план `research-full-preflight/plan.json`. Он привязан к текущему рабочему срезу, а не утверждённому будущему выпуску. Создание плана и preflight не публикуют транзакции и не исполняют research runs.

| Поле | Наблюдение |
|---|---:|
| Scope | `FULL_SIMULATION` |
| Tasks | 5024 |
| Estimated retained output | 10 181 999 243 264 B |
| Estimated largest replay | 14 156 824 576 B |
| Configured minimum free | 1 073 741 824 B |
| Estimated required free | 10 197 229 809 664 B |
| Actual free | 11 891 138 560 B |
| Estimate is bound | `false` |
| Network spend | `NONE_LOCAL_SIMULATION` |
| Status / CLI exit | `BLOCKED_RESOURCE` / 2 |

Plan SHA-256: `0dab05c5f2967e8777b6199739f2076fea08b4679e10cab1bc062eccdecc6a3b`.

Файлы: `research-full-create.json`, `research-full-preflight.json`, `research-full-preflight/plan.json`. Это оценка ресурсов, а не доказанная верхняя граница. Инструмент суммирует ожидаемые arrivals/payload/envelope/policy journals и место для replay. Больший фактический output не разрешает удалять неудобные runs или усекать журналы.

---

# Техническое задание: завершение G6/G7 на локальном стенде

## 6. Цель, входы и ответственность

Цель: получить воспроизводимые измерения и формальное решение по открытым G6/G7 исходного ТЗ, сохранив все обязательные P0/P1 критерии и отрицательные исходы. Нельзя заменять live network tests моделированием, а reference performance тестами на более мощном или непроверяемом хосте.

Перед началом ответственный инженер фиксирует:

1. Окончательный чистый commit выпуска, архив исходников/сборки и их hashes.
2. Node `22.21.1`, pnpm `10.18.3`, lockfile; Python 3.11+ для `hashlib.file_digest`.
3. Exact versions и image digests PostgreSQL, EL, CL, KZG setup, Registry bytecode/ABI, active fork и genesis, совместимые с deployment manifest.
4. Фактические paths evidence/output, владельца измерений, независимого reviewer, порядок резервного копирования результатов.
5. Для network серий: выделенный payer, server-side enforceable budget, fee caps, origins, credential files, application/schema/domain hashes, отдельные publisher/reader stores и согласованный допустимый scope расходования.
6. Неизменённый protocol index и его проверку `sha256sum -c`; срез источников и анализа до первого run.

Обязательные роли: инженер стенда готовит ресурсы и изоляцию; research исполнитель запускает зафиксированные планы и сохраняет результаты; независимый reviewer повторяет selected серии на чистом окружении и подписывает отдельное заключение. Автоматический replay авторским скриптом проверяет воспроизводимость, но не заменяет другого исполнителя.

Формат каждого результата: `PASS`, `FAIL`, `BLOCKED` или `NOT_RUN` согласно схеме соответствующего gate; фактический exit code, команда, окружение, время, путь к raw data, checksum и предел утверждения. Допустим отрицательный результат гипотезы; недопустима потеря run из статистики.

## 7. G6: эталонная производительность

### 7.1. Подготовка измерительного хоста

Нормативный профиль: 4 vCPU, 8 GiB RAM, SSD, PostgreSQL с WAL/fsync/synchronous_commit/full_page_writes, обычная авторизация и проверка подписей. Отдельная исследовательская машина может быть мощнее; её результаты не подменяют G6.

Исполняемый `apps/publisher/test/nfr-host.mjs` проверяет не рекламные параметры VM, а наблюдаемые ограничения:

- cgroup v2 CPU quota равна 4 CPU, с учётом ancestor quotas;
- memory limit равен `8589934592` bytes;
- `nproc` возвращает 4;
- storage наблюдаемой PostgreSQL data directory имеет `rotational=0`;
- data directory читается с подключённого сервера через `SHOW data_directory`, а не берётся из клиентского предположения.

Поэтому администратор должен создать наблюдаемый cgroup v2 с этими квотами и affinity на четыре доступных CPU, в котором работают и тестовый Node, и запускаемый им PostgreSQL. Просто VM с четырьмя ядрами при `cpu.max=max` не проходит текущую автоматическую qualification. Не менять verifier ради такого прохождения.

`TMPDIR` для тестовых кластеров размещается на фактическом SSD, доступном через `findmnt`/`lsblk`. Не использовать tmpfs. Проверить место под 100000 подписанных событий, indexes, WAL и raw reports. Запретить параллельные сборки, нагрузку исследовательской кампании и смену `dist` на время измерения.

Установить штатные `pg_config`, `initdb`, `pg_ctl`, `psql`, расширение `pg_stat_statements`, `openssl`, `findmnt`, `lsblk`, Node/pnpm. Launcher создаёт отдельные одноразовые PostgreSQL кластеры; основной рабочий data directory ему не передаётся. Запускать от обычного технического пользователя, которому разрешён запуск PostgreSQL, а не от root.

### 7.2. T-NFR-001 и T-NFR-002: команды

Из корня окончательной чистой сборки, уже внутри reference resource scope:

```bash
pnpm install --frozen-lockfile
pnpm build
sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS

export TMPDIR=/srv/blobbus-nfr/tmp
export BB_TEST_PG_TRANSPORT=tcp
unset BB_NFR_SMOKE BB_NFR_FULL_DIAGNOSTIC BB_NFR_REQUIRED_TRANSPORT
unset BB_NFR_SIGN_LAST BB_NFR_SMOKE_TICKS

pnpm test:nfr all /srv/blobbus-evidence/nfr-reference-r1-01
```

`/srv/blobbus-nfr/tmp` должен существовать на SSD и принадлежать исполнителю; output directory должен быть новым. При необходимости отдельного повторного запуска используются существующие selectors `admission` или `scheduler` с новым report directory. Успешный smoke допускается для подготовки, но его `SMOKE`/`DIAGNOSTIC` не заменяет финальную запись.

### 7.3. Критерии и артефакты G6

| Проверка | Условия | Критерий |
|---|---|---|
| T-NFR-001 | 60 s warmup + 600 s measurement; 20 producer; concurrency 32; payload 1024 bytes; настоящий HTTP intake, signature и DB commit | Не менее 100 новых durable accepted events/s; server p95 ≤250 ms; отсутствие скрытого reject/потери; offered/stored IDs совпадают; duplicate не учитывается как новый acceptance |
| T-NFR-002 | 100000 durable queued, 20 producer по 5000; 400 lanes; payload mix 256/257/1024/8191/8192; 600 полных ticks | p95 ≤100 ms; bounded discovery, в текущем harness максимум 4096 rows; полные payloads очереди не загружаются в RAM; сохранены slow ticks и query plans |
| T-NFR-003 | Исправные DB/RPC, сохранённые queue/nonce/cursors, controlled crash/restart | RTO ≤60 s, committed events сохранены, ready только после reconciliation |
| T-NFR-004 | Отдельный restore drill с последним доступным backup | Фактический RPO ≤24 h, RTO ≤4 h; перечислены восстановленные DB/keys/archive и исключения |
| T-NFR-005 | Global cap, hot producer, slow RPC/archive, burst выше capacity | Bounded memory/queue; сохранены отказы по причинам, deadlines, backlog и drain; нет обещания штатного SLO при перегрузке |

`scripts/test/nfr.sh` автоматически выполняет T-NFR-001/002. T-NFR-003/004/005 относятся к отдельным recovery/fault сценариям общего ТЗ стенда; наличие первых двух отчётов не закрывает остальные три.

Для T-NFR-001 сохранить `admission.json`, `admission.json.gz`, command log, exact runtime inventory, SQL settings, CPU/RSS/IO/DB waits и raw request outcomes. Для T-NFR-002 сохранить `scheduler.json` со всеми 600 samples, query plans, discovery rows, memory и phase timings. В обоих отчётах `referenceSize=true`, `runtimeChangedDuringRun=[]`; проверяемая сборка должна соответствовать заявленному commit.

Если threshold не выдержан, сохранить FAIL и profile, локализовать bottleneck и сделать новую именованную попытку после исправления. Исторический diagnostic p95 75.655102 ms от 30 ноября на 9 CPU/tmpfs остаётся diagnostic и в таблицу нормативных PASS не переносится.

## 8. G7: полная simulation-кампания

### 8.1. Замороженная матрица

| Часть | Содержание | Группы |
|---|---|---:|
| Training | 150 ячеек W1–W5 × seeds 1001–1005; полный допустимый grid из 26 configurations | 750 |
| Held-out | Те же 150 ячеек × seeds 2001–2020; defaults и training-selected B0–B7 | 3000 |
| Research | 49 строк, 24 experiment IDs; smoke + 5 training + 20 held-out seeds | 1274 |
| Полный plan | Точная регенерируемая матрица | 5024 |

B0 `calldata_immediate_v1`, B1 `calldata_batched_v1`, B2 `blob_full_timeout_v1`, B3 `bam_like_v1`, B4 `auto_current_v1`, B5 `edf_drr_auto_v1`, B6 `amfs_adapt_v1`, B7 `blobbus_v1`. Основной contrast: B7 относительно B5. B5 имеет тот же selection/admission/fairness, позволяя отдельно проверить cost waiting.

Группа включает общий корпус и несколько policy executions, поэтому 5024 не является числом независимых событий или отдельных исполнений policy. Training содержит 19500 policy executions; defaults held-out 24000, дополнительно исполняются selected configs, если они не являются явными aliases defaults.

W1–W5 включают pseudorandom и zero-heavy-80% payload content и low/medium/high fee series. W6/W7 рассматриваются как отдельные fault series, W8 как preloaded boundary. Полный каталог берётся из `design.json`, `workloads.json` и `r1-campaign-v1.json`, а не восстанавливается из вручную сокращённой таблицы.

Один run: 120000 ms warmup + 1800000 ms измеряемых поступлений + 600000 ms drain. Всего 2520000 ms. Перезапуск сохраняет первоначальный clock. Не продлевать drain после просмотра результатов. Frozen finality model 768 s может оставить поздние расходы UNRESOLVED; такие данные сохраняются с неопределённой экономией.

### 8.2. Ресурсы и бюджет

Simulation не требует Ethereum funds, PostgreSQL или запущенного EL/CL. Требуются pinned Node/Python runtime, CPU, RAM и долговременное хранилище для signed corpus/journals/replay.

По актуальному preflight проектная оценка output около 10.18 TB, с крупнейшим replay и 1 GiB свободного резерва около 10.20 TB. Практический стартовый план размещения: порядка 12 TiB свободного рабочего хранилища и отдельное хранилище сохранных копий. Это инженерный запас, а не гарантированная верхняя граница. Перед стартом и очередным run проверять фактический preflight и рост output. Не назначать `max-storage-bytes` меньше фактически необходимого объёма и не снижать оценку вручную.

`--memory-mib 2048` ограничивает heap дочернего Node, а не всю память ОС, Python, buffers и replay. Зафиксировать общий RAM/CPU лимит runner, peak RSS, CPU time, IO bytes и wall time. Полную длительность simulation нельзя вычислить умножением модельных 42 минут на группы: runner исполняет модель быстрее либо медленнее wall clock в зависимости от workload. Плановый срок уточнить по измеренным скорости/размеру репрезентативных заранее объявленных пилотов, не выбирая пилот по выгодному результату.

Модельные budgets/limits сохраняются из design: queue 100000, producer cap 5000, deadline 15000/60000/300000 ms, guard 2000 ms, normal reserve 20%, batch 126972 bytes, count 256, one blob. Simulation balance/budget и fee caps не переносить в funded network environment.

### 8.3. Подготовка неизменяемой сборки

```bash
pnpm install --frozen-lockfile
pnpm build
sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS

python3 -B apps/benchmark-runner/analysis/capture_runtime.py \
  /srv/blobbus-study/runtime-r1-20261203

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  create /srv/blobbus-study/full-r1-20261203
```

Каталоги должны быть новыми. Сохранить выданный `planSha256` отдельно от mutable status и вывод команды. Во всех следующих командах использовать analysis именно этого snapshot. Runtime capture режима `SAME_HOST_PINNED_INSTALLATION` не является переносимым node_modules archive: на другом хосте зависимости восстанавливаются по lockfile, после чего fingerprint проверяется заново.

### 8.4. Выполнение, продолжение и проверка

Ниже `PLAN_SHA256` заменяется точным значением из create, одинаковым во всей серии:

```bash
python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  preflight /srv/blobbus-study/full-r1-20261203 \
  --plan-sha256 PLAN_SHA256 --min-free-bytes 1073741824

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  run /srv/blobbus-study/full-r1-20261203 \
  --plan-sha256 PLAN_SHA256 --memory-mib 2048 --min-free-bytes 1073741824

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  report /srv/blobbus-study/full-r1-20261203 --plan-sha256 PLAN_SHA256

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  verify /srv/blobbus-study/full-r1-20261203 --plan-sha256 PLAN_SHA256 --replay
```

Preflight с exit 2 является ресурсной блокировкой, при которой runs не начинают. Для контролируемой остановки допускаются существующие `--max-runs`, `--max-seconds`, `--max-storage-bytes`; `PAUSED` не является завершением полного плана. После аварии нужен явный `--retry-incomplete`. Старые attempts сохраняются, а завершённые receipts всегда проверяются. Одновременный второй writer запрещён lock.

Все declared training ячейки должны закончиться до первого held-out. `selection.json` вычисляется по пяти training seeds, затем сохраняется общий immutable `training-release.json`. Отсутствие eligible configuration сохраняется как `NO_ELIGIBLE_CONFIGURATION` с defaults; это не успешная настройка. Нельзя вручную выбирать новую настройку, посмотрев held-out.

### 8.5. Обязательные ablations и крайние случаи

Сохранить все 24 experiment IDs/49 строк protocol matrix, включая:

- B7 без cost wait; всегда blob; всегда calldata;
- EDF без DRR, DRR без EDF; reservation 0/20/40%; per-lane fairness как отрицательный контроль;
- EWMA alpha 0.1/0.2/0.5; guard 1000/2000/5000 ms;
- archive verification off только как diagnostic overhead experiment без сопоставимых гарантий доставки;
- B6 prefix caps 8192/32768/65536/126748 marginal bytes;
- растущую цену, sparse tail, budget starvation;
- W6 duplicates 1%/10%, invalid signature, authorized conflicts, withheld predecessor, max payload;
- W7 outage/lost reply/archive/reorg и W8 queue/cap/ABI/stale/budget boundaries.

Каждая ablation меняет один фактор. `DIAGNOSTIC_VARIANT_SMOKE`, где большинство workloads сведено к W1-01, служит отладке исполнения и не считается полной нормативной серией.

## 9. G7: реальная локальная EL/CL серия

### 9.1. Матрица и исходное состояние

Для текущего поддерживаемого `electra` execution profile нормативный comparator план имеет 18 ячеек и 144 arms:

- W1-1, W2-20-256, W4-20-1: seeds 2001–2005, восемь policies для каждого seed;
- W6-duplicates-1, W6-duplicates-10, W7-outages: seed 2001, восемь policies.

Новый fork требует собственной квалификации, версии adapter/profile и отдельной серии. Ни совместимость, ни исторические gas constants не переносятся автоматически.

Каждый arm получает независимые disposable publisher DB, reader DB, payer, application/Registry context и начальный EL+CL snapshot. Для paired arms фиксируются одинаковые inputs, budgets, admission/reader/archive policy, image digests и snapshot provenance. Driver умеет продолжать run, но не восстанавливает snapshot и не очищает БД при resume. Предварительное восстановление соответствующего pristine snapshot входит в подготовку стенда.

Режим comparator: `LOCAL_DISPOSABLE_RESEARCH`, локальные loopback origins, настоящая PostgreSQL. Нужен операторский профиль с pins и `BB_RESEARCH_COMPARATOR_ENABLE=local-disposable-only`. Для каждого row сохранить фактический contextId, profileSha256, actor/control session file, publisher read-only DB credential file, workloadId, snapshot hash; для W7 fault configuration и его hash.

Budget каждой environment задаётся как exact decimal wei в `maxBudgetWei` и дополнительно ограничивается серверным enforceable ceiling. До start preflight сверяет worst-case estimate, actual balance, reserve и caps. Конкретный денежный лимит назначает ответственный за стенд по фактическим fee/cap observations. В evidence сохраняются ceiling/estimate/actual, а ключи и credential files не включаются в пакет.

### 9.2. Команды подготовки и исполнения

```bash
pnpm build
node apps/dashboard/dist/benchmark-network-comparison-cli.js identity \
  > /srv/blobbus-study/network-runtime.json
node apps/dashboard/dist/benchmark-network-comparison-cli.js matrix \
  > /srv/blobbus-study/network-matrix-template.json

node apps/dashboard/dist/benchmark-network-comparison-cli.js workload \
  W6-duplicates-1 2001 31337 0xREGISTRY_ADDRESS \
  /srv/blobbus-study/w6-input --local-disposable

node apps/dashboard/dist/benchmark-network-comparison-cli.js plan \
  /srv/blobbus-study/cells.json NETWORK_RUNTIME_SHA256 \
  /srv/blobbus-study/network-plan.json

node apps/dashboard/dist/benchmark-network-comparison-cli.js run \
  /srv/blobbus-study/network-plan.json PLAN_SHA256 \
  /srv/blobbus-study/stacks.json EXACT_STACKS_FILE_SHA256 \
  /srv/blobbus-study/network-results --allow-spend
```

Адрес и chainId в примере заменяются фактическим изолированным deployment. Workload generator сохраняет exact application/schema/workload и SHA256SUMS; inputs для остальных ячеек генерируются той же командой с соответствующими scenario/seed. `cells.json` и `stacks.json` заполняются по реальным prepared stacks, не по примерным placeholders. Canonical plan hash и hash файла с завершающим LF различаются: использовать pin нужного типа, выданный командой.

CLI выполняет arms последовательно. Для планирования 144 полных окна по 2520 s составляют 100.8 часов, без подготовки, reset, калибровки и повторов. Это арифметическая оценка измерительных окон, а не уже измеренный срок. Параллельное исполнение потребует отдельного управления независимыми стеками/планами и не должно менять сравнимость resources.

### 9.3. W7: необходимые настоящие воздействия

| Время от начала arm | Воздействие | Требуемое свидетельство |
|---|---|---|
| 240–300 s | EL proxy отдаёт 503 до upstream | Реальный отказ и успешное восстановление |
| 480–510 s | `eth_sendRawTransaction` доходит upstream, ответ теряется для caller | Фактический tx hash, время lost reply и durable publisher UNKNOWN |
| 720–840 s | Archive proxy отдаёт 503 | Фактическое обращение в окно и успешный ответ после него |
| 960 s | Reorg depth 1 выше finalized | Смена блока, сохранение родителя и прежнего finalized, новый согласованный EL/CL anchor |

Все клиенты должны идти через pinned proxies; обход proxy означает отсутствие нужного evidence. Reorg executable фиксируется по SHA-256 и запускается без shell; его успешный exit не заменяет chain observations. Нужна реализация реального reorg в управляемой EL+CL сети с выбранными client images. Это работа оператора конкретного стенда, которую нельзя воспроизвести synthetic RPC fixture.

`fault-evidence.sqlite` должен сохранить original runId/start и hash chain наблюдений. Перезапуск продолжает тот же clock; пропущенное окно становится `REORG_SCHEDULE_MISSED`. `TEST_CLOCK` не квалифицируется. Неполные воздействия остаются `OBSERVED_WITH_UNQUALIFIED_FAULTS`.

### 9.4. Аудит сетевой серии

```bash
node apps/dashboard/dist/benchmark-network-comparison-cli.js audit \
  /srv/blobbus-study/network-results PLAN_SHA256

python3 -B apps/benchmark-runner/analysis/network_comparison.py \
  /srv/blobbus-study/network-results --plan-sha256 PLAN_SHA256
```

Сохранить все 144 arm/result/receipt/journal, runtime inventories, исходные admission outcomes, фактический batch algorithm, membership, EL receipts, CL anchors, reader verification и fault evidence. Матрица должна быть полной. Отсутствующий arm, неполное наблюдение или неподтверждённый fault остаются в отчёте.

Последовательные реальные arms не получают идентичные будущие fee snapshots, поэтому `causalFeeEffectClaim=false`. Runner не наблюдает external business consumer: `applied=null`, consumer latency неизвестна. Если в итоговом исследовании заявляется business application metric, добавить отдельную настоящую инструментализацию consumer, clock-offset record и соответствующую versioned series, не заполнять пропуск временем receipt/reader.

## 10. Gas calibration и testnet qualification

### 10.1. Калибровка

Существующий `pnpm --silent bench -- report gas-calibration` воспроизводит исторические шесть Electra receipts с тремя genesis, один fit и пять checks. Его повтор полезен для проверки сохранных inputs, но не создаёт новую живую калибровку.

На каждой заявляемой fork profile требуется отдельная новая серия: одинаковые exact calldata/blob inputs, pinned Registry code/ABI, exact encoded call bytes, реальные `gasUsed`, `effectiveGasPrice`, `blobGasUsed`, `blobGasPrice`, receipt status и canonical/finality anchor. Варьировать допустимые batch sizes и payload content/ABI boundaries в заранее объявленном calibration plan. Записать modeled vs observed gas по каждой транзакции и error distribution; fit и check inputs отделить до анализа.

При расхождении model/actual gas не скрывать ошибку средним: ограничить claim соответствующим fork/input domain либо оформить исправление модели как новую версию эксперимента. Исторические six receipts и отрицательные результаты сохранить.

### 10.2. Testnet

Подготовить минимум три допустимых размера batch для обоих транспортов. Frozen design задаёт 1, 8 и 32 события: итого минимум шесть комбинаций transport/count на квалифицируемом fork. Каждая комбинация должна пройти настоящую отправку, independent retrieval, BB-1 decode/signature verification, canonical finality и receipt arithmetic.

Нужны реальный TESTNET environment, разрешённый выделенный payer с enforceable budget, подтверждённые endpoints/capabilities и отдельный reader. Приватный CLI `LOCAL_DISPOSABLE_RESEARCH` не следует переименовывать в testnet runner; текущий публичный network путь работает с `blobbus_v1`, а testnet transport qualification выполняется штатным qualified transport/deployment path.

Зафиксировать заранее batch input/domain, transport, count и deadline. После run проверить фактический transaction type и count в decoded Registry call, а не только requested parameters. Для blob получить настоящий blob/proof из поддерживаемого источника, сопоставить commitment/versioned hash и bytes. Сохранить tx hash, block hash, EL/CL genesis/fork, decoded batch hash, independent reader result и actual cost. Публичные test fixture keys не использовать с funded accounts.

Testnet подтверждает сетевую исполнимость и арифметику, а не причинный экономический выигрыш относительно других policies. Cost column testnet не смешивается с simulation/local EL+CL. Если доступ, funding scope или поддерживаемый active fork отсутствует, сохранить конкретный `BLOCKED`, продолжая остальные разрешённые локальные работы.

## 11. Метрики и правила анализа

Первичны абсолютные costs, achieved throughput, coverage и задержки. Относительные проценты допустимы только после проверки denominators и comparable cohort.

| Группа | Обязательные данные и правила |
|---|---|
| Стоимость | `gasUsed × effectiveGasPrice + blobGasUsed × blobGasPrice`; точные integer wei; data/checkpoint/revert/duplicate subtotals; paid orphan history отдельно от canonical debit |
| Бюджет | Finalized, provisional, upperReserved и UNKNOWN раздельно; cap/estimate не выдаётся за actual spend |
| Экономическое сравнение | Непустые одинаковые completed offered IDs, одинаковый coverage, settled ledgers; при UNRESOLVED либо нулевом denominator значение `null`; raw failures остаются |
| SLO | Deadline от durable acceptedAt/policyVersion; denominator все accepted, deadline которых наступил к horizon; pending due считаются misses; RPC acceptance не заменяется inclusion/finality |
| Задержка | Outbox→submit→accepted→RPC→included→finalized→verified→applied; conditional quantiles подписаны; right-censored count и нижние границы ожидания; unknown clock offsets и negative observations не скрываются |
| Fairness | Producer-level marginal ABI bytes/weight; отдельные delivered FINALIZED и scheduler-selected series; eligible active set и исключения; Jain undefined при n=0/zero service |
| Fairness tails | 60 s windows, min/max normalized service, per-producer p95/max wait, longest eligible no-service, zero-service windows и starvation counters; EDF и DRR credits не смешиваются |
| Utilization | ABI bytes, payload bytes, frame/header/field padding отдельно; fill ratio не называется payload utilization |
| Ресурсы | CPU/RSS/IO/RPC/archive physical units; денежная конверсия только с явно датированным тарифом, отдельно от network wei |

Статистика: независимая единица seed/run внутри одной workload/content/fee/source/experiment cell, paired bootstrap 10000 resamples, seed 73181, 95% CI. Все объявленные pairs сохраняются. Если хотя бы одна метрика пары undefined, нельзя строить CI по удобному подмножеству оставшихся пар. Network CI требует не менее пяти независимых seeds. Не смешивать разные workload families/fees/content/source в общий процент.

Для p99 с менее чем 10000 completed samples обязательны отметка нестабильности и число tail observations. При CI, пересекающем ноль, убедительный выигрыш не установлен. Если стоимость ниже, а misses/p95 хуже, показать trade-off. Допуск SLO фиксируется до held-out; вводить удобный допуск после анализа нельзя.

## 12. Независимый повтор и итоговый комплект

Другой исполнитель на чистом окружении повторяет минимум W1, W4 и одну fault series. Ему передаётся manifest с точными versions, protocol/analysis/runtime hashes, seeds, inputs и одной документированной командой replay. Secrets не входят в пакет.

Simulation должна дать одинаковые decisions, batch identities и integer cost. Реальная сеть сравнивается по инвариантам, покрытию, receipt arithmetic и статистике; совпадение block timestamps не требуется. Reviewer отдельно проверяет соответствие quoted claim фактическому источнику и completeness.

Итоговый архив evidence должен содержать:

1. Release commit, immutable source/build/runtime inventory, lockfile, pinned images/setup, plan/config/analysis hashes.
2. Reference host profile, NFR raw histograms/samples/counters, commands/exit codes и отчёт по T-NFR-001..005.
3. Full simulation `plan.json`, `runs/`, `receipts/`, `selections/`, `training-release.json`, `logs/`, versioned `reports/`, сохранённые incomplete attempts.
4. Network plan и все 144 arms, snapshot preparation provenance, actual algorithms/membership, receipts, reader/fault evidence.
5. Per-fork gas calibration, separate testnet combinations и ограничения actual fee comparison.
6. Скрипты построения каждой таблицы/графика, абсолютные и paired outputs, coverage/censoring/refusal/fairness tables, H1–H4 с подтверждёнными и неподтверждёнными выводами.
7. Отдельное заключение независимого reviewer, known limitations и SHA256SUMS всех передаваемых файлов.

### Условия завершения

G6 закрывается при воспроизводимых reference measurements и выполнении его thresholds, с подтверждёнными runtime/host/raw data и остальными NFR сценариями. G7 рассматривается после полной матрицы, достоверных live/testnet/calibration evidence, корректного анализа и независимого повтора. `COMPLETE` simulation означает полноту конкретного объявленного плана; оно не является автоматическим G7 PASS.

ТЗ не требует положительного процента экономии. Если исследование не подтвердило H1 либо выявило проигрышные режимы, эти выводы являются допустимым результатом завершённого исследования. UNRESOLVED, budget starvation и неудачная настройка остаются в данных и ограничивают утверждения. Самовольно убирать baseline, сокращать матрицу, увеличивать наблюдение задним числом или подменять source ради итогового PASS нельзя.

## 13. Передача интегратору

В рабочем дереве изменены только четыре файла analysis, перечисленные в разделе 2. Коммит не выполнялся. Общие `R1_STATUS.md`, backlog/traceability, frozen protocol и lockfile этим агентом не менялись. Интегратору следует включить исправления с REQ/T mappings в общий commit и текущий реестр, сохранить данную записку/логи и использовать разделы 6–12 для общего стендового ТЗ.
