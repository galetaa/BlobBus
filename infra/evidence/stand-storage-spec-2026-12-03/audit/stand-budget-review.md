# Независимый аудит стендового ТЗ: 150 GB + 50 GB, полный цикл и сохранное продолжение

Дата: 2026-12-03. Исходный commit: `f2eb0c2a807867663786fe0bf9620cea45bf8176`. Анализ исходного кода/документов, без исполнения живого стенда. Runtime и общая документация не изменялись.

## 1. Главный вывод

150 GB на исследовательские данные и 50 GB на всё сопутствующее можно и нужно задать как **жёсткие ограничения нового исполнения**, а не как уже измеренное свойство нынешнего runner. Простое разбиение существующей кампании на запуски не отменяет накопление завершённых материалов. Для обещания полного цикла в этих пределах нужны отдельные реализация и квалификация bounded storage, проверяемого компактного lossless представления и управления всеми каталогами/процессами. Если полный сохранённый результат не вмещается, система обязана остановиться до переполнения, сохранив всё уже подтверждённое; она не должна выдавать лимит ресурсов за завершение исследования.

Числа трактовать десятично: `150000000000` и `50000000000` bytes. Не подменять 150 GB значением 150 GiB. Лимит 50 GB включает все созданные проектом окружения, образы, зависимости, состояния сервисов, текущие snapshots/restore targets, temporary staging, cache и логи. Данные не должны скрыто уходить в `/tmp`, домашний cache или `/var/lib/docker` вне учёта. ОС и уже имевшиеся посторонние пользовательские данные не относятся к результату проекта, но фактическое свободное место физического устройства всё равно является отдельным ограничением.

## 2. Где нынешние документы требуют изменения

| Место | Текущее предположение | Что изменить |
|---|---|---|
| `LOCAL_STAND_COMPLETION_TZ.md` §4 `STUDY_ROOT` | Большое хранилище и backup target без лимита | Явные research/environment roots, mount/volume mapping, 150e9/50e9, права/owner, общий физический free-space check |
| §5 строка G7 | Около 10.20 TB свободного места | Историческая оценка развёрнутого накопительного формата; обязательный профиль 150/50 и qualification gate нового исполнения |
| §16.2 | 10.18 TB output + replay, порядка 12 TiB свободного рабочего места | Убрать как требование оператора; объяснить оценку и специфицировать bounded peak/retained capacity отдельно |
| §16.3–16.4 | Прямой запуск старого `campaign.py` | Сохранить как legacy диагностику. Новые команды чётко пометить будущим контрактом, а старый preflight не обходить вручную |
| §2 | 36 задач, JSON не исполняемый | Новый count после добавления задач, отдельный journal + resumable controller, что уже есть и что надо реализовать |
| §6 | Подготовка toolchain без итогового дискового учёта | Инвентаризация/размещение до download/install, запись checkpoint каждого завершённого шага |
| §7.1 | Повторный запуск приложения | Отличить app resume от resume всей квалификации; явный config/state, не `make start` default main |
| §10–12 | Отдельные скрипты, иногда disposable auto cleanup | Связать с общим lifecycle, private original retention и atomic evidence export; не уничтожать intermediate evidence из cleanup trap |
| §15 | Непрерывные performance интервалы | Pause между измерениями; interrupted окно сохраняется и повторяется целиком, не склеивается |
| §17 | 144 independent prepared arms | Последовательная подготовка одного arm, измеренный reorg peak, один проверенный pristine baseline, архивирование завершённых материалов перед освобождением mutable среды |
| §20 | Архив содержит развёрнутые `runs/` и всё сразу | Полный логический набор может находиться в проверенном lossless контейнере; bounded streaming verifier/export/replay, без требования распаковать всю кампанию |
| §21 | Несколько copies/source/build/restore | Учитывать peak одновременного размещения оригинал+stage+копия; последовательный installed rehearsal, без duplicated all-evidence archive |
| §22 порядок | Только approved resource plan | Перед полноценной G7 обязательны storage/controller implementation и qualification; после всех G0–G8 окончательный бюджет/continuity audit |
| `LOCAL_STAND_CHECKLIST.json` `requiredInputs.STUDY_ROOT` | approximately 10.20 TB | 150e9 bound + ссылка на профиль |
| Checklist LS-25 action/pass | available capacity покрывает весь старый полный расчёт и replay | Peak working set + final retained data fit + hard-guard proof; старый estimate только baseline evidence |
| Checklist LS-26/27/30/31/36 | Без общих continuation/footprint критериев | Обязательные checkpoint/artifact receipts, footprint journal, recovery proof, no missing/overwritten attempts |
| `AGENTS.md` §18 и research instructions | Требуется raw retention, нет resource-specific процесса | Дополнение владельца 150/50, сохранение всех исходов, нельзя обещать сжатие без измерения; новая версия storage/runtime требует новой кампании |
| `R1_STATUS.md`, current README | Старые блокировки/краткий ресурсный план | Обозначить новый обязательный implementation gap, старые historical preflight/evidence сохраняются |

Не редактировать frozen bytes `SPEC_BASELINE.md`, `docs/13_BENCHMARKS.md`, `docs/05_SCHEDULER.md`, `docs/19_ADR.md`, `docs/20_SOURCES.md` и protocol manifests ради диска. Новый storage profile оформлять отдельным дополнением/версионированным contract. Обновить generated full TZ и MANIFEST штатным способом после канонических правок.

## 3. Существующий код: что действительно есть

- `Makefile` явно различает default Git-main fixture (`start` reset, `resume` preserve) и explicit config ordinary lifecycle. Это **не** универсальный stand orchestrator.
- `docs/LOCAL_STAND_CHECKLIST.json` прямо задаёт `automaticExecution: false`. Поля `executions` сейчас шаблон для фактов, не автоматически сохранённый журнал исполнения.
- `infra/compose/compose.yaml` имеет CPU/RAM/pid limits, но не disk quotas и не ограничение Docker log driver. `pgdata`/`objects` создаются как named volumes, фактически под DockerRootDir.
- `infra/m0/devnet.yaml` задаёт один Geth/Lighthouse participant для M0. A7 требуется отдельная новая topology/driver; её peak storage не измерен. Нельзя выдавать эту одноузловую конфигурацию за минимальную реальную reorg topology.
- `infra/m0/prepare-devnet.mts` создаёт private devnet directory через `mkdtempSync(join(tmpdir(), ...))`; только задания `STUDY_ROOT` недостаточно.
- `infra/m0/run.sh` создаёт одноразовую сеть и cleanup trap. Текущий полный запуск нельзя объявить продолжаемым после power loss без отдельного controller/evidence contract.
- `packages/db/test/postgres.sh` использует `mktemp -d`; PG data наследует `TMPDIR`. Для G6 путь обязан находиться на наблюдаемом SSD, не на tmpfs.
- `scripts/release/prepare.py` использует temp checkout плюс sibling staging directory и copied source/build. Нужно измерять пик этих одновременных копий; `TMPDIR` можно направить в учтённое место.
- `scripts/security/scan.py` получает явный cache path; temporary raw scan outputs идут в `tempfile.TemporaryDirectory`. Vulnerability DB имеет предел свежести 48 h. После длинной паузы требуется новая актуальная scan attempt, не сохранение старого PASS как свежего.
- `infra/recovery/pg-native.sh`/`reader-native.sh` сохраняют database в target stage, но Unix socket directory жёстко создают `/tmp/blobbus-pg.*`. Даже небольшой metadata footprint учитывать либо устранить escape в новой инфраструктуре.
- `apps/dashboard/src/benchmark-network-comparison-cli.ts` ловит SIGINT/SIGTERM. `benchmark-network-comparison.ts` сохраняет initial inspection, prepared context, runtime/profile pins и для незавершённого arm вызывает resume с исходными durable deadlines. Это resume наблюдений, **не остановка реального времени**. Если хост выключен, пропущенные измерения нельзя изобразить отсутствием нагрузки.
- После завершения simulation нужен matching replay receipt/result SHA, но само название `verify --replay` не является доказательством bounded disk usage; новый verifier должен обрабатывать материал поточно/по ограниченной единице.

## 4. Реалистичный ресурсный контракт

### 4.1. Учёт

Создать `storage-profile.json` и `storage-inventory.json`. Для каждого пути: canonical path, filesystem UUID/device, mount, quota project/user, owner, logicalBytes, allocatedBytes, category, retention class, high-water mark, резервирующий процесс/step. Docker layers/volumes/container writable layers/logs, Kurtosis engine/artifacts, pnpm store, браузер, Trivy DB и `/tmp` включаются явно. Hardlinks/reflinks считать корректно без двойного физического учёта и без ложного вычитания реально отдельных copies.

Две раздельные квоты; пересечение roots или symlink escape запрещено. На одном физическом устройстве проверять также shared actual available bytes и filesystem reserved/metadata space. Объём резервирования команды включает её worst-case временные копии и завершение flush/seal. Существующие рабочие данные пользователя не удаляются ради прохода.

### 4.2. 50 GB ancillary

Не утверждать заранее, что полный reorg topology/DR укладывается. Установить жёсткую квоту 50e9, аварийный запас внутри неё и qualification test. Начальный пример распределения, **плановые envelope, не замеры**:

| Категория | GB |
|---|---:|
| Source/build, pinned tools, общий package/browser cache | 10 |
| OCI image layers, Kurtosis/security tooling/cache | 10 |
| Активная DB/SQLite/archive и EL/CL/validator working state | 15 |
| Одновременный baseline snapshot/restore/release staging | 8 |
| Журнал controller и служебные временные файлы | 2 |
| Неприкосновенный аварийный reserve | 5 |
| Всего | 50 |

Распределение допускает перераспределение до запуска при сохранении лимита 50 GB и неизменности научного дизайна. Оно не означает 15 GB объективно достаточно для live chain; пилот обязан подтвердить. Последовательность позволяет переиспользовать mutable working area, но не удалять единственную копию completed artifacts. Сохранённые research evidence и снятые ради исследования manifests/receipts/checkpoints относятся к 150 GB, а не переименовываются в ancillary для обхода квоты. Внешний remote DB/storage footprint должен называться отдельно; не преподносить внешний archive как бесплатное выполнение полностью локального 150/50 profile.

### 4.3. Guard

Порог допуска нового unit = возможность удержать уже сохранённые результаты + conservatively reserved active unit + seal/verification/replay/export peak + emergency reserve внутри квоты и actual filesystem free. Одного периодического `du` недостаточно для жёсткого предела: OS quota/isolated filesystem и ограниченный writer предотвращают гонку overshoot. Аварийный reserve заранее резервируется, недоступен обычному data writer и нужен для journal/checkpoint. Если будущая фаза не помещается, сохранить `PAUSED_RESOURCE`/конкретную причину, а не начать с надеждой на сжатие.

## 5. End-to-end pause/resume по этапам

| Этап | Контракт остановки | Возобновление |
|---|---|---|
| Installation/download/build | Закончить atomic artifact или сохранить incomplete staging+log; процессы имеют владельца и run ID | Verify digest готового шага, reuse valid cache; незавершённый шаг новая попытка; старый лог сохранён |
| Protocol/unit/browser regressions | Не смешивать partial assertion set с PASS | Повторить только interrupted suite, предыдущие завершённые результаты переиспользовать при неизменных pins |
| App/cloud mutation | Закрыть intake новых команд, сохранить request/body/idempotency/revision и receipt/UNKNOWN | Reconcile исходную команду; не генерировать новый ключ для старого неизвестного результата |
| Live publisher | Flush DB/journals, не уничтожать nonce family, signed bytes, budgets, producer outbox/consumer ACK | Verify installation/domain/keys, reconcile chain и только затем new sends |
| NFR timed run | По умолчанию stop-after-current; immediate stop сохраняет raw prefix как interrupted | Новый полный непрерывный interval; временные куски не склеивать |
| Simulation | Checkpoint точного model state+PRNG+queues+clock+artifact cursor на объявленной безопасной границе | Проверить snapshot/pins, продолжить с durable checkpoint, независимо от wall-clock паузы |
| Live research arm | Stop-after-current сохраняет полноценный arm; immediate stop сохраняет фактические timed observations/UNKNOWN | Пропущенное окно не продлевать. Reconcile/закрыть interrupted attempt; при необходимости новый arm attempt на pristine baseline; не стирать interruption |
| Fault/reorg | Вернуть связность только scoped owned resources, journal связывает mutation с original schedule | Повторная mutation идемпотентна; stale schedule не исполнять заново задним числом |
| Backup/restore | Stage никогда не считается committed backup; sealed original сохраняется | Verify all manifests и actual restore assertions; no sender auto-start; reconcile перед promotion |
| Security/image scanning | Preserve scanner/db/source hashes и partial report | Новая scan attempt при stale DB/changed source; старый результат остаётся historical |
| Report/export/independent replay | Публиковать только проверенный immutable chunk/manifest | Resume по sealed chunk index, не распаковывать всё сразу |
| Final sign-off | Только читает итоговый immutable dossier | Changed candidate/evidence digest invalidates applicable signature, остальные факты сохранены |

Эти требования относятся ко **всему G0–G8**, не только к `campaign.py`. Верхнеуровневый journal должен сообщать done/current/pending, durable checkpoint sequence, last safe boundary, active command, owned processes/services, remaining capacity, exact resume command. Все задачи и их dependencies должны быть из этого журнала восстанавливаемы после reboot, а не требовать помнить место в Markdown.

SIGKILL/power loss не позволяют обещать сохранение данных, существовавших только в RAM. Спецификация должна требовать transaction/durable write-ahead фиксации прогресса до признания его выполненным; подтверждённые units не повторяются, незавершённая часть сохраняет имеющийся durable prefix. Для полного raw prefix факты наблюдения журналируются синхронно/батчами с обозначенной transaction boundary; нельзя обещать zero loss непринятого ingress.

## 6. Задачи и критерии

Стабильные LS-01..36 не переиспользовать. Добавить отдельные ID, названия/количество согласует интегратор:

1. Capacity map, private roots, owner/quotas и disk budget journal: до heavyweight install.
2. Реализация bounded storage с lossless encode/decode, chunked verify/report/export и reservation protocol.
3. Реализация durable общего stand controller и checkpoint journal; существующие scripts адаптировать без изменения протокола.
4. Реализация штатной паузы/возобновления и технических faults (SIGTERM/SIGKILL/reboot/ENOSPC) с сохранными attempt history.
5. Capacity qualification: заранее объявленные representative pilot cells, hard-limit proof, измерение live/DR/environment peak и projection итогового сохранённого full dataset; не выдавать пилот за full G7.
6. Полный цикл новой pinned campaign при указанных пределах, затем streaming verify и independent replay.
7. Final footprint and continuity audit для всего G0–G8.

Нельзя создать dependency cycle: LS-25 начинает новый plan после реализации/квалификации storage/controller; pilot может иметь отдельный diagnostic plan и не зависеть от LS-26 full execution. Calibration LS-28 сейчас зависит LS-25, а LS-26 зависит LS-28; новую предварительную storage qualification нельзя делать зависимой от LS-26/28.

### Минимальная техническая приёмка ограниченного профиля

- Ни один принадлежащий работе writer не превышает 150e9/50e9 на всех измеренных peak; используется фактическая enforced quota, а не только размер финального ZIP.
- Сохранилась полная матрица/длительности/seeds и immutable training freeze; нет pruning failed/expensive runs.
- Uninterrupted и paused/crashed simulation дают эквивалентные canonical decisions/identities/integer costs, при проверке exact lossless reconstruction всех удаляемых raw bytes.
- Все completed и interrupted attempt artifacts доступны после resume/reboot и финального экспорта, по manifest видно не только хорошие результаты.
- Остановка допускается на каждой фазе, включая generation/encoding/verify/export/replay; final completion не требует другой большой temporary FS.
- Реальные clock-sensitive испытания сохраняют честную interrupted classification и повторяются в новом attempt, а не продлевают исходное окно.
- Нет незарегистрированного процесса/volume, symlink escape, global docker prune либо удаления пользовательских данных.
- Другой оператор стартует из инструкции с нуля, останавливает, перезагружает, читает status и выполняет одно явно заданное resume; итоговые G0–G8 подтверждаются по evidence, не по JSON template.

## 7. Что нельзя заявлять сейчас

Не запускались новые Docker/Kurtosis/live/NFR/G7; 50 GB не измерены на целевом стенде. Нет нового full-cycle controller и нового bounded campaign storage. Наличие текущих make resume и campaign --max-runs не доказывает требуемую новую возможность. Не задавать оператору команды `stand init/run/pause/resume` как существующие, пока они не реализованы и не включены в проверенный release.
