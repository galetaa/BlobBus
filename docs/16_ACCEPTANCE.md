# 16. Приемка, доказательства готовности и выпуск

Версия: 1.1.0. Этот документ определяет **будущую приемку реализации**. Составление ТЗ, наличие интерфейсного макета, успешная компиляция либо расчетная экономия не означают прохождение приемки. На дату подготовки этого документа программные тесты BlobBus по нему не выполнялись.

Основа — [SPEC_BASELINE.md](../SPEC_BASELINE.md), [12_TEST_STRATEGY.md](12_TEST_STRATEGY.md), [13_BENCHMARKS.md](13_BENCHMARKS.md). Соответствие каждому требованию отражается в [21_TRACEABILITY.md](21_TRACEABILITY.md). Порядок выполнения работ задан в [17_IMPLEMENTATION_PLAN.md](17_IMPLEMENTATION_PLAN.md).

## 16.1. Объем приемки

MVP закрывает все P0: подписанное событие BB-1, оба транспорта, реестр, независимый reader, непрерывные lane, durable outbox/inbox, безопасное разрешение UNKNOWN, доступный основной интерфейс и базовые эксплуатационные процедуры. R1 дополнительно закрывает все P1: полный checkpoint relay/reader workflow и ограниченную полноту до них (минимальный контрактный ABI уже развернут в P0), полное сравнение policies, NFR, fault/DR кампании, archive recovery и evidence package. P2 не требуется для R1: BAM adapter, BLS/ZK, on-chain consumer, participant payments, online key rotation и дополнительные сети.

| ID | Требование | Приоритет | Метод проверки |
| --- | --- | --- | --- |
| REQ-ACC-001 | Принимать конкретный commit, build digest и versioned config; после изменения повторять затронутые gates. | P0 | Release manifest и CI provenance. |
| REQ-ACC-002 | Все обязательные функциональные invariants должны иметь PASS, без unresolved S0/S1. | P0 | Test reports и defect register. |
| REQ-ACC-003 | Продемонстрировать независимое восстановление finalized диапазона и consumer result без publisher DB; в R1 дополнительно подтвердить prefix до checkpoint. | P0 | A2 и A8 в выбранном scope, сетевой аудит зависимостей. |
| REQ-ACC-004 | До R1 предоставить NFR measurements, fault campaigns и backup restore drill. | P1 | G5/G6 evidence. |
| REQ-ACC-005 | Выводы о стоимости/новизне основаны на воспроизводимом исследовании, включая отрицательные результаты. | P1 | G7 и независимый replay. |
| REQ-ACC-006 | Все supported chain/client/fork combinations перечислены и проверены; ограничения видны пользователю. | P0 | Compatibility manifest и UI/API states. |
| REQ-ACC-007 | Перед передачей имеются runnable setup, runbooks, migrations, recovery/rollback и ownership. | P1 | Чистая установка другим исполнителем. |
| REQ-ACC-008 | Решение PASS/BLOCKED/FAIL сопровождается evidence и ответственным; отсутствие данных не трактуется как успех. | P0 | Подписанный внутри проекта acceptance record. |

## 16.2. Контрольные этапы

Обозначения G0–G8 являются приемочными gates, а не дополнительными спринтами. Их можно выполнять совместно с этапами плана. Ответственный за разработку готовит evidence; проверяющий подтверждает assertions независимо, насколько позволяет состав команды. В небольшой команде допускается совмещение ролей с явной записью, но не фиктивная независимая экспертиза.

| Gate | Предмет | Обязательное evidence / условие PASS | Уровень |
| --- | --- | --- | --- |
| G0 | Замороженная спецификация | Domain/ABI/state/limits согласованы; pinned dependencies, chain schedule, reference host, schemas и source licenses; нет TBD в P0 критическом пути. | MVP |
| G1 | Protocol/contract | Golden vectors, signature/codec/contract negative cases выбранного scope; deployed bytecode совпадает с build; schema hashes воспроизводимы. Контрактные checkpoint hash/signature cases входят уже в P0, чтобы immutable Registry сразу имел полный ABI; end-to-end checkpoint/completeness cases дополнительно обязательны для R1. | MVP |
| G2 | API/storage/delivery | Admission durability, sequence/conflict races, outbox/inbox crash matrix, idempotency и role isolation PASS. | MVP |
| G3 | Chain E2E | Blob и calldata receipt, независимое тело, verified finalized application; reorg/UNKNOWN gates, supported capability manifest. | MVP |
| G4 | UX/security | Основные journeys, auth/RBAC/session, no secret leakage, error/empty/conflict/unavailable states; нет открытых S0/S1. | MVP |
| G5 | Reliability/archive/DR | Fault matrix, оба archive failure paths, восстановление до checkpoint, backup RPO/RTO с фактическими измерениями. | R1 |
| G6 | Performance | Полные NFR runs на reference host, raw histograms и throughput/reject counters; thresholds baseline соблюдены. | R1 |
| G7 | Research | Восемь presets, training/held-out разделение, cost reconciliation, coverage/censoring/fairness, ablations, replay чужим исполнителем. | R1 |
| G8 | Release handover | Artifacts/checksums/SBOM/licenses, чистая установка, runbooks, rollback/incident drill, release notes, owner и limitations. | R1 |

Ни gate, ни отдельный тест нельзя закрыть screenshot зеленой панели без данных. Для внешнего RPC outage выставляется BLOCKED с причиной. Для исправленного дефекта требуется повтор нарушенного кейса и связанных regressions; весь цикл не повторяется без конкретного риска.

## 16.3. Сквозной приемочный сценарий

Базовый fixture: 3 разрешенных producer, у каждого 2 lane, по 10 событий в lane; всего 60 уникальных событий. В каждой lane три разных job проходят `JobCreated→JobStarted→JobCompleted`, затем создается четвертый job. Поля соответствуют строгим demo schemas из [03_PROTOCOL.md](03_PROTOCOL.md); `consumedUnits="1"` у каждого завершения. Ожидаются18 completed jobs,6 created jobs,60 inbox records и6 cursor на sequence10. Business projection, inbox и cursor меняются в одной транзакции. Schema bytes, payload/signature vectors, ожидаемые eventId и business-state digest закреплены. Отрицательные сценарии используют отдельный fixture/снимок, чтобы conflict не загрязнял happy path.

| Сценарий | Дано → действие | Обязательный результат |
| --- | --- | --- |
| A1. Чистая установка | Пустые volumes и зафиксированные secrets/config → другой исполнитель следует README. | Сервисы готовы, auth включена, chain/registry/domain подтверждены; версии и schema hashes совпали. |
| A2. Blob путь | Базовый fixture → producer outbox, publisher batch, реестр, независимый reader без publisher DB, consumer. | 60 VALID событий после finalized+available;6 cursor со sequence10;18 completed/6 created jobs; receipt/commitment проверены. |
| A3. Повтор через calldata | После A2 те же events → другой publisher, тот же реестр и domain, calldata. | EventId не изменились, появились новые occurrences; projection и60 inbox records не изменились; повторные сетевые расходы учтены. |
| A4. Gap и поздний predecessor | Свежий lane → reader получает seq3 до seq2 при известном seq1, затем seq2. | Cursor останавливается на1; после валидного2 проходит до3. Publisher intake такого gap отдельно дает409. |
| A5. Equivocation | Две подлинные разрешенные подписи одной позиции → публикация/доставка. | Evidence обеих версий сохранено; lane спорная; второй эффект отсутствует. Если первая применена, UI прямо сообщает это. |
| A6. Crash/UNKNOWN | Fault hooks до/после durable commit, после RPC accept до ответа и после consumer commit до ACK → restart. | Нет потери committed events, второго локального эффекта и unsafe nonce reuse; UNKNOWN разрешен chain evidence либо остается явно unresolved. |
| A7. Canonicality | Pre-final reorg → новая canonical branch; отдельно несовместимый finalized anchor. | В первом случае orphan/replay без необратимого эффекта; во втором HALT и incident evidence. |
| A8. Archive replay | Publisher DB недоступна, reader DB пустая, сеть не отдает старое тело → восстановить из archive. | Верный commitment каждого тела; те же60 eventId,6 cursor и business projection. Для R1 проверена полнота до6 checkpoint. Контрольный corrupt archive отвергнут. |
| A9. Недоступность | Оба архива и сетевое тело недоступны → completeness до checkpoint. | UNAVAILABLE и точный gap; никакого complete/применения пропуска. После восстановления тела продолжение возможно. |
| A10. Нагрузка/исследование | Зафиксированный release candidate → NFR и comparison suites. | Измерения подтверждают targets; report воспроизводим и раскрывает misses/rejects/costs, даже если B7 проигрывает. |

Протокол A2/A3 хранит связь каждого eventId с occurrences и subscription effect. Сравнение восстановленного состояния выполняется по каноническому списку `(lane,sequence,eventId)` и business-state digest; глобальный порядок между независимыми lane не требуется. R1 checkpoint на sequence10 доказывает только данный prefix каждой lane. Появление неизвестного более позднего события не опровергает честно ограниченную формулировку полноты.

## 16.4. Измеримые критерии

Correctness допускает ноль нарушений подписей, commitment, authorization, lane continuity, local deduplication и durable commit semantics на обязательных тестах. «Ноль найденных нарушений» относится к выполненному набору, не является доказательством отсутствия любых ошибок. Необходимо ноль непройденных обязательных subcases, в том числе граничных значений.

Performance gates: 100 новых accepted events/s, payload≤1024, 20 producer, concurrency32, 10 минут, p95 admission≤250 ms; scheduler p95 tick≤100 ms при100000 durable queued; restart RTO≤60 s при исправной DB; отдельный backup DR RPO≤24 h/RTO≤4 h. Условия и определения — T-NFR-001..005. Нет неявного распространения этих чисел на публичную сеть, finality, disk loss или перегрузку.

Deadline/fairness проверяются на заданных prerequisites: доступные transport/budget/nonce, соблюденные admission limits, определенная capacity. В overload сценариях PASS означает корректный учет и объяснимые нарушения SLO без потери инвариантов, а не невозможное обслуживание всей нагрузки. Для исследовательской приемки нет обязательного «снижения стоимости на X%»: требуются сильные baselines и проверяемый вывод. Заявленный выигрыш допускается в release notes только вместе с cohort, workload, coverage, интервалом неопределенности и исключениями.

## 16.5. Состав evidence package

Пакет приемки **создается при реализации**, не подменяется настоящим архивом ТЗ. Он содержит:

1. Release manifest: commit, build/container digests, dependencies, SBOM, лицензии, config hashes, chain/domain/registry и supported forks.
2. Traceability: requirement ID → implementation → test IDs → run/evidence → status; отдельно обоснованные N/A для P2.
3. Test reports: assertions, seeds, regression corpus, sanitized logs, crash/fault matrix, contract artifacts и live receipts.
4. Recovery evidence: backup manifest, archive checksums, независимый replay, event/state comparisons, измеренные RPO/RTO.
5. Research evidence: protocol freeze, fixtures/traces, configs всех presets, raw decisions/metrics, cost ledger, scripts и report.
6. Delivery docs: setup, API/SDK примеры, migrations, runbooks, known limitations, release notes и список ответственных.

Каждый файл имеет checksum; секреты, funded private keys и персональные данные исключены. Для доказательств с закрытым доступом указать путь/владельца/срок хранения; недоступный проверяющему материал не закрывает gate. Проверка отозванного либо измененного artifact повторяется по новому digest.

## 16.6. Выпуск, откат и передача

До promotion выполнить backup, проверить свободное место/retention, ключи, funds/budget, chain capabilities и alert routing. Затем применить совместимые migrations, развернуть candidate, выполнить read-only probes и ограниченный smoke с тестовым appId/manifest. Проверить, что UNKNOWN attempts старого процесса reconciled, leases/fencing действуют и producer outbox не очищен.

Rollback относится к приложению и совместимой схеме, а не к уже опубликованным Ethereum транзакциям. Не удалять occurrences и durable queue ради возврата версии; raw signed tx сохраняются до разрешения. Если schema downgrade небезопасна, остановить affected writer и выполнить forward repair по runbook. Для нового несовместимого registry/domain нужен отдельный migration plan; подмена адреса не сохраняет eventId.

При передаче инженер эксплуатации выполняет хотя бы одну рестарт-процедуру, одно восстановление и один разбор BLOCKED_GAP/UNKNOWN по документации. Зафиксировать owner signing keys, archive, DB backups, dependencies/fork upgrades и incident response. В документации явно указать пределы: EOA-only, один appId и blob на batch/tx, отсутствие online rotation, доверие canonicality source, срок собственного архива, локальная граница exactly-once и отсутствие доказательства истинности прикладных вычислений.

## 16.7. Шаблон решения о приемке

```markdown
# Acceptance record
Release / commit / build digest:
Configuration / chain / fork / registry:
Scope: MVP | R1
Evidence package checksum:
Reviewer / date:

| Gate | PASS/BLOCKED/FAIL | Evidence | Defect / limitation |
| --- | --- | --- | --- |
| G0 | | | |
| G1 | | | |
| G2 | | | |
| G3 | | | |
| G4 | | | |
| G5 | | | |
| G6 | | | |
| G7 | | | |
| G8 | | | |

Mandatory tests passed / failed / blocked / skipped:
Open S0/S1 defects:
Measured NFR and environment:
Confirmed / unconfirmed research claims:
Known limitations and accepted S2/S3 issues:
Rollback / restore drill evidence:
Decision and responsible owner:
```

MVP нельзя обозначать завершенным R1. Отдельное обоснованное решение по S2/S3 не отменяет обязательные протокольные инварианты и не позволяет скрыть непройденный NFR. Если условия приемки меняются, сначала версионируется ТЗ и критерий, затем выполняется новая проверка; результат не подгоняется задним числом.

## 16.8. Дополнительная приёмка адаптированной курсовой

G0–G8 сохраняют исходную силу. Полный R1 v1.1 также включает APP/CLOUD нормы: локальный CRUD и remote persistence нельзя отложить какP2. До технической передачи проверяются T-APP-001..012 и T-CLOUD-001..012; до учебной сдачи — T-COURSE-001..012, отчёт и защита по [22](22_COURSEWORK_ALIGNMENT.md)/[23](23_REPORT_AND_DEFENSE.md). Наличие этой документации подтверждает только определённость требований.

C0 — тема/календарь/полный scope; C1 — работающая система, localCRUD, cloud2device, UI и UML; C2 — отчёт и оформление; C3 — evidence/reproducibility; C4 — репетиция и live demo; C5 — подтверждённые загрузка/защита/результат. C5 зависит от внешнего учебного процесса и не закрывается заранее в техническом release record. Статусы «R1 технически принят», «учебный комплект готов», «отчёт загружен» и «защита состоялась» различны.

Дополнительные сквозные сценарии: A11 local create/read/update/delete + restart persistence; A12 publish/delete race и immutable history; A13 owner account→login→password→cloud profile; A14 два устройства, shared view/note, revision conflict и cloud outage. Их подробные assertions — глава24 и тесты12. Инженерные A1–A10 остаются обязательными.

В release evidence включить schema/migration versions обеих прикладных БД, screenshots/steps, actual remote commit, two-device observations, UML exports, report format review, bibliography/code source map и rehearsal record. Оценку определяет преподаватель; потенциальные100баллов не обозначаются как полученные.
