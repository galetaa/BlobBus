# Аудит дискового бюджета BlobBus: переход к 150 GB

Дата: 03.12.2026. Исходный runtime: `6860a92a04df66e1f6fd2d84a07254e29566ffbf`; документы перед новой задачей: `f2eb0c2a807867663786fe0bf9620cea45bf8176`. Анализ исходного кода и уже существующих локальных evidence. Production runtime не изменялся, полная кампания не запускалась.

## 1. Что означает оценка 10 TB

10 TB не является минимальным аппаратным требованием BlobBus и не является измеренным размером результатов. Это аналитическая оценка хранения всех результатов полного simulation study одновременно в нынешнем файловом представлении.

`apps/benchmark-runner/analysis/campaign_plan.py`, функции `expected_offers`, `expected_payload`, `row_storage_estimate`, `make_plan`, формируют для каждой задачи:

```text
estimatedOutputBytes = ceil(expectedOffers *
    (2 * expectedPayloadBytes + 4096 + 2048 * policyCount)) + 1 MiB
```

`expectedOffers` является математическим ожиданием Poisson arrivals, с учётом burst, а не строгим максимумом. 2*payload относится к исходному представлению payload; 4096 и 2048*policyCount являются консервативными allowance на envelope/метаданные. Расчёт намеренно не предполагает конкретную степень сжатия. В `resourceEstimate.method` прямо указано, что оценка не является точным размером или вероятностной верхней границей.

Для сохранённого full plan:

| Часть | Группы | Оценка, bytes |
|---|---:|---:|
| Core training | 750 | 2 695 279 964 160 |
| Core held-out | 3000 | 7 237 722 685 440 |
| Research smoke | 49 | 9 576 792 064 |
| Research training | 245 | 47 883 960 320 |
| Research held-out | 980 | 191 535 841 280 |
| Все группы | 5024 | 10 181 999 243 264 |

Training считает 26 различных конфигураций согласно tuning grid. Held-out оценён как 16 конфигураций (8 default и до 8 выбранных), хотя совпадающие default/selected реально могут ссылаться на один журнал. В группу входит общий входной cohort и несколько policy journals. 5024 не равно числу отдельных запусков политик.

Зафиксированный preflight добавил крупнейшую группу для replay (`14 156 824 576` bytes) и свободный резерв 1 GiB. Итого `10 197 229 809 664` bytes требуемого свободного места. Источник: `infra/evidence/r1-completion-2026-12-03/resource-preflight/research-full-preflight.json`, `plan.json`.

**Вывод:** пакетирование исполнения допустимо и нужно. Само пакетирование не решает накопление всех результатов, если продолжать сохранять каждый gzip-журнал в прежнем виде и никогда не переносить/не переупаковывать его.

## 2. Что делает текущая программа

`analysis/campaign.py:preflight()` суммирует `estimatedOutputBytes` всех ещё не подтверждённых задач. `run` вызывает этот preflight до цикла исполнения. `--max-runs` проверяется только внутри цикла. Поэтому `--max-runs 1 --max-storage-bytes 150000000000` не позволяет начать full plan на 150 GB: проверка всё равно требует прогноз всего остатка кампании.

`--max-seconds`, проверка free space и `used_bytes` ограничивают работу после запуска, но не являются жёсткой файловой квотой. Проверка выполняется между действиями и при опросе дочернего процесса каждые 0.2 секунды; при остановке предусмотрено до 30 секунд reconciliation. Файл может расти между проверками. `used_bytes` суммирует `st_size` обычных файлов, что не равно фактически выделенным блокам, не учитывает правильно shared inode ownership, файловые метаданные, иной mount и посторонний рост на томе. Это необходимо исправить для строгого лимита.

Внутри `core-run.ts` cohort уже общий для всех arms конкретной группы. `core-journal.ts` уже пишет concatenated gzip, закрывая блок примерно каждые 131072 исходных bytes. Поэтому «добавить gzip» не является новой оптимизацией. Replay также заново генерирует проверяемые выходы в временном каталоге.

`campaign_analysis.py:checked_run()` сегодня требует физические файлы каждой группы на прежних путях, сравнивает их SHA256 с receipt, сверяет hashes журналов с result, и требует независимый replay receipt, связанный с SHA256 именно этого `result.json`. `safe_file` запрещает symlinks. `checked_training_release` напрямую читает manifests/results пяти training seeds для каждой cell. Простое перемещение готовых групп в сторонний ZIP или подмена symlink ломает проверку; требуется версия artifact resolver/формата, согласованная с run, seal-training, analysis и verify.

## 3. Реальные размеры, а не расчётные обещания

Замерены только исторические существующие результаты, без новой execution. Значения не считаются квалификацией полной текущей кампании.

| Набор | Offered | Arms | Общие gzip bytes | Cohort gzip | Policy gzip |
|---|---:|---:|---:|---:|---:|
| W1-01, medium, seed 1 | 193 | 8 | 730425 | 89838 | 640587 |
| W4-5-100, medium, seed 1 | 9640 | 8 | 35692660 | 12859081 | 22833579 |
| W5-10-124 fairness, seed 1 | 38593 | 1 | 58067772 | 51076242 | 6991530 |

Исторический архив full-duration DECLARED_SLICE W1-01/pseudorandom/medium (5 training +20 held-out) содержит 25 `result.json`, 2 232 554 bytes cohort gzip и 23 153 875 bytes policy gzip. Общий распакованный размер 35 027 964 bytes, archive 25 265 884 bytes; это слабая нагрузка, не репрезентативная оценка W2-100-8192.

Аналитически core имеет примерно 216 271 800 offered-копий между всеми тремя fee profiles. Сам input не зависит от fee profile: после byte-verified дедупликации по scenario/content/seed остаётся примерно 72 090 600 offered records. Одни псевдослучайные payload bytes ветки pseudorandom дают ожидаемые 89 214 796 800 bytes. Если считать только ненулевые значения zero80 примерно 1/5 payload, обе ветки содержат около 107 057 756 160 bytes соответствующих данных ещё до signatures, eventIds, позиций zero80, envelope, журналов решений и результатов. Это **не нижняя граница сжатия**: данные детерминированно генерируются, поэтому квалифицированный точный recipe может кодировать их существенно компактнее. Это показывает, почему plain gzip и дедупликация между fee profiles сами по себе ещё не доказывают итоговые 150 GB.

### Диагностическая проверка словаря

Локальный скрипт `measure_storage.py` прочитал два исторических набора policy JSONL. Он заменил повторяющиеся JSON string tokens вида `"0x..."` на ссылки в общий словарь, затем сжал lexical stream и словарь. Для каждого входного файла восстановленный **несжатый поток bytes** проверен на полное равенство исходному и SHA256. Исходные файлы не менялись.

Метрики и hashes входов: `storage-diagnostic.json`.

Это только демонстрация технического потенциала. Она не включает полный контейнер/индексы/границы файлов, не восстанавливает байты исходного gzip-контейнера, использует RAM целиком для малого примера, не включает аварийные tails/logs и не квалифицирует формат evidence. Оценивать полную кампанию по коэффициенту одного W4 запрещено.

## 4. Реализуемый целевой подход

Основной путь должен быть полностью локальным: 150 000 000 000 bytes для research и 50 000 000 000 bytes для окружения/сопутствующих данных. Внешний 10-TB архив не вводить как скрытую обязательную зависимость.

Целевой compact evidence pack должен хранить всю информацию исходных артефактов в проверяемо обратимом представлении. Предлагаемые уровни:

1. Общие immutable объекты входных данных, schema, runtime, manifests, traces, dictionary eventIds/lanes/configs с content-addressed references. Разрешена дедупликация только после совпадения полного SHA256/bytes, а не по сходству имён.
2. Для synthetic deterministic inputs: pinned generator/runtime/format и точный recipe, все параметры, остановочные границы и остаточные bytes. Перед заменой исходного materialized входа decoder обязан восстановить **именно исходные bytes**; должны совпасть длина и SHA256, а при доступном исходнике прямое сравнение потоков. Recipe должен входить в автономный пакет со всеми зависимостями. Один seed+hash без квалифицированного decoder и доказанного roundtrip не удовлетворяет полной сохранности.
3. Для actual observed policy rows: dictionary encoding, typed columns, varint/delta integers, run-length encoding и lossless chunk compression. Все значения, порядок строк и словарные identity сохраняются. Любые predict-and-residual методы обязаны хранить residual actual output; нельзя считать новым исполнением планировщика восстановление ранее наблюдённого результата без доказанного byte-identity конкретного артефакта.
4. Wall-clock progress, stdout/stderr, worker/process identity, failures, exception details, checkpoint frames, incomplete suffixes, сетевые receipts, фактические headers/blob/KZG/archive/DB evidence считаются наблюдёнными данными. Их сохранять как есть либо обратимым codec с фактическим roundtrip. Детерминированная synthetic recipe не заменяет их.
5. Финальные summaries и graph tables являются производными view; их недостаточно для сохранения полного результата. Не удалять проигрышные, failed, stopped, censored, empty-cohort, costly или duplicate/reverted наблюдения.

Исследовательская методика, seeds, все группы/arms и frozen source bytes не меняются. Добавление compact format, resolver и checkpoint semantics требует новой research storage/protocol version и нового immutable runtime snapshot/plan identity. Исторические receipts/архивы не переписывать.

### Критичная разница raw stream и gzip bytes

Современные receipts хешируют файл `.jsonl.gz`, а также журнал содержит `rawSha256`. Decoder, восстанавливающий только JSON lines, недостаточен для старого `sha256` gzip-файла. Допустимые пути:

- сохранять оригинальный gzip stream как immutable object для legacy runs;
- хранить exact decoder, compression version, boundaries, header/options и residual bytes, доказав равенство исходного **gzip** по всему потоку;
- для новой версии evidence заранее нормативно определить canonical logical byte stream и новый storage manifest, сохранить оригинальную conversion attestation. Нельзя молча менять hashes старого result/receipt.

Самый понятный путь для новых кампаний: новая canonical evidence version, chunk identities и raw-stream digest, materialized exports восстанавливаются детерминированно; прежние legacy runs read-only через отдельный reader. При этом проверять сохранность каждого исходного artifact в его нормативном byte representation, не только «получились те же средние».

## 5. Плановый бюджет 150 GB

| Зона | Лимит decimal GB | Назначение |
|---|---:|---|
| Durable retained evidence | 90 | Все sealed chunks, manifests, indexes, checkpoints, receipts, failed/stopped attempts, incident logs, итоги |
| Active execution | 30 | Текущая ограниченная партия, незакрытые сегменты, workspace |
| Independent replay | 15 | Один поток/группа replay, по chunks, без полного дубликата кампании |
| Pack/resume staging | 10 | Transactional replacement, pending packs, restore cache, recovery journals |
| Emergency reserve | 5 | Закрытие сегмента, WAL, fsync metadata, остановка и фиксация состояния |
| Итого | 150 | Одновременно всё research-owned пространство |

Это первоначальные **квоты проектирования**, а не доказанный фактический размер. Active/replay/staging резервы нельзя одновременно продавать нескольким воркерам. 50 GB окружения не используется для тайного переполнения research. Исторические импортированные результаты и raw unpack, если находятся на этой машине, входят в явную квоту соответствующего owned store; ссылки на внешний диск не дают fictitious local-only PASS.

Старая largestTask estimate 14.156 GB близка к replay15 GB и не является bound. Поэтому новый runner обязан поддерживать bounded chunks / streaming verifier и предусматривать task exceeding limit; просто увеличить memory или перенести временные файлы в `/tmp` запрещено. `TMPDIR` и producer of every temporary file должны быть внутри budgeted roots.

## 6. Квалификация вместимости

До полного запуска необходима implementation/pilot gate. Обязательные representative cases включают W2-100-8192 для обоих content variants, W3-burst, W4-20-100, тяжёлую W5, полную training-grid26 configurations, held-out default/selected aliases и distinct arms, W6/W7 failures, W8 preloaded, repeated stop/restart и упаковку interrupted prefix. Нельзя квалифицировать по W1-01.

Измерять как минимум logical bytes, allocated blocks/FS quota, максимальный transactional live set, replay/workspace peak, полное reversible representation всех артефактов, скорость encode/decode, CPU/RAM и dirty pending space после power-cut. Экстраполяция общей retention по полному immutable plan является предварительной оценкой с раскрытой методикой, не финальным PASS.

Финальный acceptance: вся обязательная матрица пройдена, все результаты и промежуточные attempts остаются доступны из автономного пакета, все roundtrips/replay/coverage checks успешны, high-water marks research≤150e9 и ancillary≤50e9, не было скрытого внешнего spill, пользователь может остановить и продолжить весь workflow.

Если модель/фактический результат не влезает, статус `IMPLEMENTATION_BLOCKED_STORAGE`, сохраняются уже полученные данные, дорабатывается формат/исполнение. Нельзя автоматом уменьшать число seeds, policy arms, timeline, выключать replay или стирать неуспешные попытки. Внешний архив допустим лишь как отдельный явно выбранный пользователем профиль, не как условие основного local-only acceptance.

## 7. Что означает «остановка с полным результатом» для объёма

Нынешний stop завершает текущий modeled run состоянием STOPPED; повтор незавершённой задачи архивирует её и запускает заново. Это не продолжение serialization состояния в середине simulation. Новый контракт должен фиксировать этот разрыв и реализовать checkpoint/resume, иначе частые паузы будут многократно дублировать данные.

Checkpoint не должен делать полную копию каждого предыдущего checkpoint. Нужны immutable shared chunks и небольшой durable указатель на последний согласованный cut. Полные исходные prefixes/results остаются восстановимы через ссылки. Truncated хвосты после crash сохраняются как отдельное forensic evidence; нельзя их включать в подтверждённую последовательность.

Даже с таким форматом невозможно гарантировать бесконечное число уникальных failures/логов при фиксированном конечном диске. При исчерпании бюджета программа обязана сохранить уже полученное, остановиться до переполнения и сообщить причину. Это не потеря результатов; это честная остановка. Полноценный checkpoint/resume минимизирует новые данные от обычных пользовательских пауз.

## 8. Файлы, потребующие реализации в отдельной задаче

- `apps/benchmark-runner/analysis/campaign.py`: preflight incremental envelope вместо полной raw суммы, reservations, статус, пауза/возобновление, artifact resolver, unpack cache.
- `campaign_plan.py`: новая execution/storage identity и раздельные peak-working/retained estimates без изменения frozen matrix.
- `campaign_analysis.py`, `select_training.py`, `paired.py`: чтение authenticated chunk views без требования всей raw кампании на диске; сохранить receipt-result binding, training chronology, coverage и пустые-cohort guards.
- `src/core-journal.ts`, `core-run.ts`, `core-replay.ts`, `core-stop.ts`, соответствующие research runner files: bounded durable journal chunks, state checkpoints, deterministic restart, raw observation preservation, exact decoder.
- CLI/Make wrappers: новый объявленный контракт, compatibility старых кампаний, no-reset resume, structured status, квоты research/ancillary.
- Storage conversion/recovery tests: interrupted pack, crash до/после manifest commit, corrupt dictionary/reference, undeclared runtime drift, unavailable decoder, disk/inode low-water, writer lock и exact imports/exports.

Эти требования описывают будущую реализацию. Нельзя документировать новые flags как уже доступные команды или объявлять текущий `campaign.py` соответствующим 150 GB mode.
