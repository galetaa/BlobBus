# Приложение E. UML-модели прикладного контура

**Версия: 1.1.0. Статус: проектные модели будущей реализации.** Четыре модели двух типов UML — классов и последовательности — предназначены для отчёта с пояснениями. Они не подтверждают выполнение кода/испытаний. Основание: COURSE-2026, с. 7; [глава 22](../docs/22_COURSEWORK_ALIGNMENT.md).

Полные поля/ограничения определены в [главе 24](../docs/24_LOCAL_CRUD_AND_CLOUD.md), [модели данных](../docs/07_DATA_MODEL.md), [архитектуре](../docs/02_ARCHITECTURE.md) и [протоколе](../docs/03_PROTOCOL.md). Диаграммы не заменяют физическую схему; при изменении реализации обновлять их вместе с пояснениями.

## E.1. Локальные сущности: черновик, публикация и outbox

**UML-LOCAL-CLASS.** Область модели — единый локальный JobCatalog demo-producer в SQLite. Все показанные сущности принадлежат этому producer; consumer projection и publisher queue находятся в других БД и на рисунке отсутствуют.

```mermaid
classDiagram
    direction TB
    class JobDraft {
        +UUID draftId
        +bytes32 appId
        +string jobId
        +string title
        +string state
        +string revision
        +bytes32 publishedEventId
    }
    class BusinessJob {
        +string jobId
        +string executorId
        +bytes32 taskDigest
        +uint64 requestedUnits
    }
    class OutboxEntry {
        +bytes32 eventId
        +uint64 sequence
        +bytes payload
        +bytes signature
        +string status
    }
    class ProducerLane {
        +address producer
        +uint64 producerEpoch
        +bytes32 streamId
        +uint64 lastSequence
        +bytes32 lastEventId
    }
    class JobCommandReceipt {
        +UUID operationId
        +UUID actorId
        +UUID idempotencyKey
        +bytes32 requestHash
        +string outcome
    }
    JobDraft "0..1" --> "0..1" BusinessJob : published snapshot
    BusinessJob "1" --> "1..*" OutboxEntry : job events
    ProducerLane "1" --> "0..*" OutboxEntry : ordered entries
    JobCommandReceipt ..> JobDraft : stable draftId reference
    JobDraft ..> ProducerLane : permitted lane
```

JobDraft изменяем до публикации. `publishedEventId` появляется у PUBLISHED, `signature` outbox — после подписания. Optional поля относятся к хранилищу; nullable wire fields не вводятся.

Кратность draft↔business `0..1`: DRAFT ещё не создал job, а другой reference workflow мог создать job без UI draft. У job есть исходное и последующие события; outbox entry относится к одной lane. Полный lane включает chain/registry/app context BB-1.

Пунктир — зависимость, не FK с cascade delete. Receipt сохраняется после удаления DRAFT. Обязательные reservation/audit опущены ради читаемости. Уникальность jobId ограничена **локальным каталогом app**, не глобально независимыми producer DB.

После publish snapshot и подписываемые bytes/digest/sequence неизменяемы. Бизнес-состояние развивается событиями, подпись/status outbox — worker workflow. DELETE удаляет только DRAFT и его reservation, сохраняя published job/outbox/receipts/history.

## E.2. Создание, публикация и фоновое подписание

**UML-LOCAL-SEQUENCE.** Producer включает HTTP service и фоновые workers с общим ownership. BFF проверяет session/CSRF/current grants, producer — доверенный service/actor context и auth revision. Браузер не задаёт доверенную личность.

```mermaid
sequenceDiagram
    actor U as Пользователь
    participant B as BFF
    participant P as Producer
    participant D as SQLite
    participant S as Signer
    U->>B: Create или PATCH draft
    B->>B: Session, CSRF, текущие grants
    B->>P: Валидная команда и actor context
    P->>D: DRAFT, reservation, audit, receipt в одной transaction
    D-->>P: COMMIT
    P-->>B: 201 create или 200 edit
    B-->>U: Подтверждённые ID и revision
    U->>B: Publish с revision и stable key
    B->>B: Проверить текущие publish grants
    B->>P: Publish и доверенный actor context
    P->>D: BEGIN IMMEDIATE, receipt и draft/lane
    D-->>P: Текущее состояние
    alt Уже есть совпадающий receipt
        P->>P: Использовать сохранённый outcome
    else Новая команда и валидный DRAFT
        P->>P: Exact payload, Event fields, eventId
        P->>D: Business job и PENDING_SIGNATURE outbox
        P->>D: Lane head, reservation, PUBLISHED draft
        P->>D: Audit и SUCCEEDED receipt
    end
    P->>D: COMMIT
    D-->>P: Durable result
    P-->>B: 202 и сохранённый eventId
    B-->>U: Зафиксировано локально
    Note over P,S: Фоновая работа после commit
    P->>D: Прочитать PENDING_SIGNATURE
    D-->>P: Неизменяемые digest и fields
    P->>S: Подписать сохранённый digest
    S-->>P: ECDSA signature
    P->>P: Проверить signature и recovered address
    P->>D: CAS signature и READY_TO_SEND
    D-->>P: COMMIT
```

Новая команда предварительно проверяет revision/state/lane/manifest/quota/reservation. Конфликт revision/key, отсутствие прав либо PUBLISHED дают предусмотренную ошибку и rollback; эти отрицательные ветви подробно заданы главой 24.

`BEGIN IMMEDIATE` сериализует publish/update/delete. До commit сбой откатывает изменения; после commit повтор key/body возвращает receipt без нового sequence. HTTP 202 подтверждает локальную команду/outbox, не подпись, admission, inclusion или finality.

Signer вызывается **без SQL lock**, подписывает сохранённый digest. Ошибка оставляет PENDING_SIGNATURE; CAS сохраняет bytes/eventId. После READY_TO_SEND retry использует сохранённую подпись. Дальнейшие publisher/chain/reader/consumer шаги заданы [главой 06](../docs/06_DELIVERY_AND_RECOVERY.md) и вынесены за пределы этой диаграммы.

## E.3. Облачные сущности и области доступа

**UML-CLOUD-CLASS.** Структура относится к удалённой PostgreSQL `bb_cloud`. Названия классов — понятные доменные имена таблиц, а не требование использовать ORM. Локальные accounts/password hashes и immutable events в этой БД не хранятся.

```mermaid
classDiagram
    direction TB
    class CloudWorkspace {
        +UUID id
        +UUID installationId
        +string name
        +int revision
    }
    class Membership {
        +UUID workspaceId
        +UUID localUserId
        +string status
    }
    class Profile {
        +UUID workspaceId
        +UUID localUserId
        +string displayName
        +string locale
        +string timezone
        +int revision
    }
    class SavedView {
        +UUID id
        +bytes32 appId
        +UUID ownerUserId
        +string visibility
        +json filters
        +int revision
    }
    class EventNote {
        +UUID id
        +bytes32 appId
        +bytes32 eventId
        +UUID authorUserId
        +string body
        +int revision
    }
    CloudWorkspace "1" --> "0..*" Membership : members
    Membership "1" --> "0..1" Profile : own profile
    CloudWorkspace "1" --> "0..*" SavedView : saved queries
    CloudWorkspace "1" --> "0..*" EventNote : annotations
```

Composite key `(workspace_id, local_user_id)` связывает membership/profile. Provisioning обеспечивает оба в одной remote transaction; `0..1` отражает ограничение схемы, не разрешение неполного onboarding. localUserId — логическая ссылка, **не межбазовый FK**.

Обязательные workspace_apps/receipts/audit опущены. Membership не расширяет local scopes; workspace_apps ограничивает app. View/note имеют полный chain context. Note.eventId не FK в reader; новая note требует проверки metadata/прав и не меняет валидность события.

Profile и PRIVATE view доступны своему владельцу; shared records ограничены membership/app grants. Edit/delete/moderation следуют главе 24. Credentials и keys отсутствуют. DELETE view/note сохраняет audit/receipt и signed events.

## E.4. Remote commit, второе устройство и конфликт

**UML-CLOUD-SEQUENCE.** Предусловия: два устройства с действительными local sessions одного автора WORKSPACE view (либо отдельно проверенным правом owner moderation), active membership и разрешённым app. Оба actor context имеют право PATCH данной view, а не только чтение. Исходная revision=5 прочитана обоими. Один browser не передаёт результат другому; устройство B выполняет новое чтение authoritative remote DB через BFF.

```mermaid
sequenceDiagram
    actor A as Устройство A
    actor B as Устройство B
    participant F as BFF
    participant D as Remote PostgreSQL
    A->>F: PATCH view, revision 5, stable key
    F->>F: Session, CSRF, текущие grants
    F->>D: BEGIN и parameterized SET LOCAL context
    F->>D: Membership, RLS, receipt lookup, CAS 5
    alt Remote transaction успешна
        D-->>F: Revision 6 и receipt metadata
        F->>D: COMMIT
        D-->>F: Commit подтверждён
        F-->>A: 200, revision 6
    B->>F: Refresh view
    F->>F: Повторно проверить local identity и scope
    F->>D: Новая read transaction и validated context
    D-->>F: Разрешённая view с revision 6
    F->>D: COMMIT
    F-->>B: View, revision 6, no-store
    B->>F: PATCH устаревшей формы, revision 5
    F->>D: Новая transaction, context, CAS 5
    D-->>F: Revision conflict
    F->>D: ROLLBACK
    F-->>B: 409 REVISION_CONFLICT
    else Ошибка до commit
        F->>D: ROLLBACK при доступном connection
        F-->>A: Явная ошибка без ложного success
    end
    Note over A,D: Outage не заменяется mock данными
```

Revision=6 читается только после успешного commit. Потеря связи **в момент COMMIT** означает `503 OUTCOME_UNKNOWN`, не доказанный rollback: повторить тот же key/body с lookup receipt в новой transaction. Эта отдельная отказная ветвь подробно задана главой 24.

BFF использует одно connection на transaction и parameterized `set_config(..., true)` из server auth. RLS/column grants ограничивают rows/ownership; context не остаётся следующему actor после commit/rollback. Runtime не owner/BYPASSRLS и не имеет migration credentials.

Outage даёт явную ошибку; несохранённый текст остаётся в памяти формы. После восстановления — refetch либо точный retry. Local pipeline сохраняет свои правила. Distributed ACID с local control не заявляется; provisioning имеет отдельный статус.

## E.5. Использование в отчёте и проверка изображений

| Model ID | Рекомендуемая подпись рисунка | Раздел отчёта | Что объяснить рядом |
| --- | --- | --- | --- |
| UML-LOCAL-CLASS | Структура локального каталога заданий и outbox | 2.3 UML / 2.5 Локальная модель данных | Mutable draft, связь с immutable snapshot, кратности, отсутствие cascade |
| UML-LOCAL-SEQUENCE | Публикация задания и фоновое подписание | 2.3 UML / 2.8 Надёжность | Atomic commit, stable digest, идемпотентность, граница HTTP 202 |
| UML-CLOUD-CLASS | Сущности облачного рабочего пространства | 2.3 UML / 2.6 Облачная модель | Membership/profile, shared/private records, отсутствие cloud authority над событиями |
| UML-CLOUD-SEQUENCE | Обновление общей записи с двух устройств | 2.3 UML / 2.6 Облачная модель | Commit до success, новый remote read, CAS conflict, outage/unknown outcome |

Сохранить Mermaid source, экспортировать SVG/PNG закреплённым renderer, записать его версию и checksum export. Исключить secrets, внешние загрузки и интерактивные ссылки.

Проверить рендер, читаемость на странице, стрелки/кратности и отсутствие обрезки. В отчёте назначить последовательный номер, подпись **под рисунком по центру**, ссылку из текста и пояснение. UML — проектная иллюстрация, не UI screenshot и не результат продуктового теста. Evidence: EV-COURSE-007 из [приложения F](F_COURSEWORK_EVIDENCE.md).

