# 17. Процесс разработки от подготовки до передачи

## 1. Организация и оценки

План задает зависимости и результаты этапов. Календарные оценки ниже — оценка для планирования, не договорный срок: **12–16 недель для исходного технического ядра** для небольшой команды из трех специалистов с доступом к проверяющему; при одном разработчике ориентир **24–36 недель для исходного технического ядра** с сокращением параллельной работы. Уточнение выполняется после M0 и первых двух законченных вертикальных сценариев. В исходный объем входят тесты, UI, исследования и восстановление. Адаптация v1.1 добавляет localCRUD/cloud и учебный комплект: предварительный резерв ещё2–4 командные недели или4–8 недель одного исполнителя, часть работ параллельна; это оценка планирования, уточняемая по фактическому прогрессу M0. Оценки не являются обещанием успеть к1декабря2026 и не заменяют подтверждённый индивидуальный календарь.

Роли: TL — ведущий инженер/protocol owner; BE — backend/SDK; CH — Ethereum/DevOps; QA — тестирование и research; FE — UI. Один человек может совмещать роли, но автор критического изменения не должен быть единственным проверяющим crypto/nonce/atomicity acceptance. В учебном проекте reviewer может быть руководитель или приглашенный разработчик.

## 2. Этапы и выходные артефакты

| Этап | Ориентир усилий команды | Вход | Работы | Выход и условие перехода |
|---|---|---|---|---|
| M0: техническая квалификация | 1–2 недели | ТЗ и доступная test environment | Выбор одной сети, active fork, EL/CL/RPC, KZG bindings; реальный send/retrieve; pin dependencies; manifest и risks | M0 qualification и G0: blob/calldata roundtrip как раннее evidence, точный capability manifest; G3 повторяется после сборки полного pipeline |
| M1: protocol и foundation | 1–2 недели | M0, frozen BB-1 | Monorepo/CI, config, schemas, protocol codec/hash, strict validation, golden vectors, migration skeleton | Cross-language fixtures, bounded decoder fuzz, clean build, review protocol |
| M2: registry и chain adapters | 1–2 недели, частично параллельно M1 | Hash/ABI constants | Foundry contract/tests/deploy сразу с минимальным checkpoint ABI, transaction builder, receipt scanner, archive primitives | ABI/codehash manifest, negative tests, real chain evidence |
| M3: durable producer/publisher | 2 недели | Protocol, DB, chain builder | Atomic outbox, strict intake, queue, basic prefix batcher, nonce coordinator, UNKNOWN/replacement, budgets | Calldata и blob producer→publisher→chain; crash matrix до/после send |
| M4: independent reader/consumer | 2 недели | Registry logs, verifier, archive | Scan, retrieval, conflicts/gaps, finality/reorg, delivery leases, inbox/business/cursor | P0 end-to-end и independent restore без publisher DB; MVP gate |
| M5: full scheduler и checkpoints | 2 недели | Correct durable pipeline | EDF/prefix propagation, DRR/reserve/tokens, causal predictor, explain traces, signed checkpoints | P1 policy invariants, checkpoint bounds, fairness/overload fixtures |
| M6: UI и operational hardening | 1–2 недели, начинается ранее | Стабильные API | Полные исходные UI sections и jobs/workspace/users, RBAC/BFF, local CRUD/remote PostgreSQL, metrics/alerts, resource limits, runbooks, migrations и backup drill | UI E2E, security review, NFR targets, restore evidence |
| M7: исследования | 1–2 недели | Frozen implementation и test gates | 8 presets, training/held-out protocol, fee traces, paired runs, ablations, анализ | Reproducible report, raw traces, uncertainty, отрицательные результаты |
| M8: выпуск и передача | 1 неделя | G0–G7 и исправленные defects | Clean install, release rehearsal, документация, demo защиты, ownership | R1 acceptance record, immutable release bundle, operational handoff |

Часть backend, UI contracts и QA подготовки выполняется параллельно. P0 Explorer, базовый policy editor/control API и navigation shell всех трех разделов выполняются вместе с M3/M4 до MVP; M6 расширяет их для полного scheduler/Benchmark Lab и проводит R1 hardening. Критическая зависимость M0→M1/M2→M3/M4→M5→M7→M8 не устраняется добавлением UI разработчика. Запрещено «экономить время» пропуском UNKNOWN/reorg/inbox для публикации красивой демонстрации.

## 3. Первая вертикальная цепочка

Первый законченный сценарий после M1/M2: фиксированный demo producer создает событие, подписывает EIP-712, publisher сохраняет его и публикует через calldata, reader с отдельной БД извлекает из chain input, проверяет, ожидает finality, consumer обновляет локальную проекцию. Затем тот же сценарий проходит через реальный blob. Только после этого добавляются scheduling optimization, многопользовательские UI и объемные эксперименты.

MVP включает корректные P0 свойства: immutable identity, strict codec/signatures, lane prefix, safe nonce/retry, независимый reader, finality и inbox. Базовый MVP batcher может использовать FIFO+size/timeout с guard по ближайшему effective head deadline, включая минимальный deadline зависимого queued потомка и cost-aware transport. Это временная implementation policy; он не выдается за завершенный `blobbus_v1` и не заменяет ни один зафиксированный comparator. R1 требует полную политику раздела05 и все P1.

## 4. Definition of Ready задачи

Задача принимается в работу, когда известны requirement IDs, зависимые интерфейсы, вход/выход и ошибки, observable acceptance, fixtures и владелец. Для изменения protocol bytes нужен заполненный ADR и ожидаемый version impact. Для DB задачи требуются invariants, indexes, transaction boundary и migration plan. Для UI задачи — role/state/error/loading/empty/accessibility flow. Для эксперимента — заранее frozen hypothesis, cohort, seeds и критерий анализа.

Неизвестный RPC method или несовместимый binding — самостоятельный M0 spike с timebox и evidence, а не скрытый TODO в production adapter. По завершении spike принимается конкретное проверенное решение либо этап BLOCKED с описанной причиной.

## 5. Definition of Done изменения

Изменение завершено после review, meaningful targeted tests для измененных инвариантов, types/lint/build, документации API/config/errors, обновления traceability и changelog. Новые counters имеют units/cardinality; ошибки не раскрывают secrets; DB writes имеют ownership/idempotency/recovery behavior. Если затронуты shared types/codec, выполняется consumer compatibility test.

Для неблокирующего UI текста не требуется бессмысленно дублирующий тест. Для crypto, signed bytes, денежного ledger, nonce, cursor или policy state обязательны граничные и отказные tests. Не компенсировать отсутствие точного test assertion высоким общим процентом coverage.

Каждый PR объясняет проблему, поведение после изменения, связанные REQ/T IDs, проверку и материальные риски. Большой PR делится по проверяемым слоям, но в main не оставляется путь, который возвращает202 без durable store либо объявляет mock blob реальным.

## 6. Контроль изменений ТЗ

Версия1.1.0 фиксирует решения. Patch ТЗ уточняет текст без изменения wire/acceptance behavior; minor фиксирует совместимые расширения интерфейсов/процедур с явным указанием обязательности; v1.1 добавляет обязательные P1 учебные и прикладные требования при неизменном BB-1 wire; breaking protocol change требует новой protocol version независимо от номера Markdown. Изменение schema bytes меняет schemaId. Изменение registry/chainId меняет domain и eventId. Online операционная policy revision не меняет ранее принятый deadline.

Изменения crypto/lane/conflict/finality требуют protocol owner + независимый reviewer. Изменения benchmark после held-out запуска не перезаписывают исходную гипотезу: создается новый experiment version, прежний результат остается доступен. Нельзя смягчить приемочные критерии задним числом ради PASS без отдельного согласованного scope decision.

## 7. Review checkpoints

| Момент | Что проверяется | Материал |
|---|---|---|
| После M0 | Реальные network capabilities и отсутствие silent fallback | Receipt, retrieval evidence, pinned manifest |
| После M1 | Бинарная совместимость и hash identity | Vectors, ABI diff, fuzz findings |
| До M3 merge | Crash consistency и nonce ownership | SQL boundaries, fault sequence, raw tx lifecycle |
| До MVP | Reader independence и local exactly-once scope | Empty DB restore, ACK-loss tests |
| До M5 freeze | Fairness/WAIT алгоритм без future leakage | Decision replay, progress-only state tests |
| До M7 | Честность comparator/tuning/cohort | Preregistered matrix, seeds, metric definitions |
| До R1 | Security/DR/NFR и known limitations | G0–G8 record, owner checklist |

## 8. Риски и конкретные реакции

| Риск | Ранний сигнал | Мера и ответственный |
|---|---|---|
| Blob wrapper/retrieval несовместимы с active fork | RPC rejects либо full blob не восстановлен | M0 блокирует дальнейший promise; CH выбирает проверенный adapter, повторяет gate |
| Архив отсутствует после сетевого retention | Failed archival queue, missing object inventory | Двойной write/retry, independent copy, restore drill; OPS |
| Scheduler усложняется быстрее, чем проверяется | Недетерминированные traces, скрытые ledger mutation | Чистая policy, ablations, фиксированные tie-break и CAS progress; TL/QA |
| UI скрывает различие finality/availability/validity | Один зеленый verified badge для всех осей | Contract view model и state E2E; FE/QA |
| Nonce reuse после crash/backup | Account nonce diverges from durable attempts | HALT sender, reconcile всех known hashes, без auto reuse; CH |
| «Новизна» повторяет BAM/AMFS/threshold policy | Исчезает различие после baseline mapping | Сузить claim до измеренной комбинации/условий; research owner |
| Большой backlog расходует RAM | Heap растет с100000payloads | Metadata indexes, bounded snapshots и memory profiling; BE |
| Late conflict после применения | Новая подлинная версия старой позиции | Disputed evidence, block lane, ручное расследование; TL/consumer owner |
| Scope превышает учебный срок | M0/M3 отставание, много P2 | Заморозить P2, пересчитать ресурсы/календарь и явно фиксировать незавершённость; промежуточный MVP не заменяет полный R1 или обязательные критерии курсовой; project owner |
| Результаты зависят от одного trace | Выигрыш исчезает на held-out workload | Несколько scenarios/seeds, confidence intervals и raw data; QA |

## 9. Передача и дальнейшее сопровождение

Release bundle должен позволять другому инженеру повторить build, развернуть demo, отправить оба транспорта, вызвать duplicate/crash/GAP и восстановить consumer. В handoff фиксируются владельцы ключей, контракта, конфигурации, архива, backup, fork upgrades и research artifacts. При смене Ethereum fork повторяется qualification transport path; наличие старого PASS не переносится автоматически.

После передачи первая эксплуатационная проверка выполняет read-only health/capability/archive inventory, затем controlled smoke. Реальные пользовательские данные, открытый публичный сервис и funded production keys требуют отдельного rollout scope. Настоящее ТЗ не утверждает, что такое развертывание уже выполнено.

## 10. Встроенный учебный поток работ

На M0 определить approvedTopic/институт/группу/ФИО, actual defenseSlot/reportUploadDeadline и доступность remote DB; не подставлять неизвестные значения. C0 не требует выдуманного согласования: неизвестные реквизиты помечаются UNKNOWN в course metadata, C0 остаётся NOT_RUN либо BLOCKED с конкретной причиной; подготовительные технические работы продолжаются в разрешённом scope. В PDF защиты начинаются1декабря, но личный слот и дата зачётной недели не указаны.

M1–M2: ER/UML class/sequence, макеты и visual rationale, skeleton будущего отчёта, data dictionary, cloud role/TLS spike. M3: JobDraft CRUD и publish transaction с crash/idempotency tests. M4–M6: remote workspace/provisioning, защищённый HTTPS, UI journeys, device matrix и local/cloud restore. M5–M7: полный scheduler/checkpoints/исследования без сокращения, source comparison и честное описание вклада. M6–M8: actual screenshots каждого шага, code appendix с release commit, research results в отчёте, automatic TOC/форматирование/render review, slides/live rehearsal и optional recording. После freeze исходников переснять изменившиеся UI-кадры.

Технические milestones не подменяются оформлением отчёта. Учебный chapter3 должен описывать фактически собранные функции, а не автоматически копировать будущие требования ТЗ. C1–C4 проверяют полноту подготовки, C5 фиксирует реальную сдачу по факту. Поля календаря, владельцы и detailed checklist —23/F. Backlog дополнен BB-071–088, исходные BB-001–070 сохраняются.
