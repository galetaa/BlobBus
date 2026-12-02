# 24. Прикладной контур: задания, локальный CRUD и облачное рабочее пространство

**Версия 1.1.0. Статус: нормативное задание на разработку, реализация и испытания ещё не выполнены.** Глава дополняет полный R1; все исходные требования протокола, scheduler, восстановления, безопасности и исследований сохраняются. Новые функции обязательны P1 для поставки, адаптированной к курсовой. Основание: [COURSE-2026, с. 7–9, 12–13, 20] в [реестре источников](20_SOURCES.md).

## 24.1. Назначение и выбранные решения

Пользователь должен управлять реальными демонстрационными заданиями, наблюдать их публикацию через BlobBus, проверять историю и совместно исследовать её с другого устройства. Поэтому добавляются два согласованных прикладных контура:

1. **Локальный JobDraft** — черновик задания в SQLite demo-producer. До выпуска события пользователь выполняет полный CRUD. Публикация атомарно превращает выбранную редакцию в неизменяемые business/outbox данные. Работа с черновиком не требует облака.
2. **Общее сетевое рабочее пространство** — PostgreSQL для профилей, участников, сохранённых представлений Explorer/Benchmark и заметок. Размещение допускается у провайдера или на собственном серверном узле. BFF получает доступ по TLS; браузеры работают через HTTPS-приложение. Сохранённое изменение читается вторым устройством из той же серверной БД.

Эти функции связаны с основной задачей системы. Черновик управляет источником JobCreated, а совместные представления и заметки помогают разбирать результаты и аномалии. Заметка не устанавливает VALID/FINALIZED, не изменяет payload и не заменяет доказательства reader. Ethereum, RPC и S3 остаются своими компонентами и не засчитываются как облачная прикладная БД.

Reference provider — **Supabase hosted PostgreSQL**; это вариант размещения, а не обязательный поставщик. Поддерживается также собственный PostgreSQL на сервере приложения. Используется SQL-подключение постоянного серверного BFF, без Supabase Auth/Data API/Realtime как обязательных зависимостей. Две вкладки на одном физическом устройстве подтверждают только изоляцию сессий. Сервер и БД на машине A плюс обращение через продуктовый UI с машины B составляют допустимый двухмашинный стенд курсовой. Третий узел и платный managed provider не требуются. При размещении у провайдера его версия, endpoint и ограничения фиксируются при развёртывании. Возможности SQL-подключения, TLS и RLS описаны в [S38–S39](20_SOURCES.md). Дальнейшие численные ограничения — решения проекта, не лимиты Supabase.

**Уточнение владельца от 29.11.2026.** Пользователь подтвердил, что ранее запускал сервер и БД на одной машине, а со второй обращался к серверу. Это принимается как подтверждение двух физических машин для учебного сценария. Источник факта — сообщение владельца; новая независимая инструментальная проверка такой топологии в текущем окружении не заявляется. Архивные однокомпьютерные browser fixtures и их `physicalDevices: 1` остаются неизменными. Логическое разделение локальных protocol stores и общей `bb_cloud`, полномочия, TLS, CAS и реальные commit сохраняются при совместном физическом размещении.

## 24.2. Границы владения и развёртывания

| Данные | Authoritative store | Кто пишет | Влияние отказа |
|---|---|---|---|
| JobDraft, publish command receipt, business job, producer outbox | SQLite demo-producer на локальном узле | Только demo-producer HTTP/business service | Недоступны новые команды этого producer; восстановление требует его local backup |
| Publisher queue, attempts, budget/nonce ledgers | Local PostgreSQL publisher | Publisher | Прежние правила UNKNOWN/reconcile; облако не принимает управление |
| Reader evidence, cursors, occurrences | Отдельная local PostgreSQL reader | Reader | Независимый rebuild по chain/archive; cloud notes не источник восстановления событий |
| Accounts, password hashes, BFF sessions, grants | Local PostgreSQL control | Control/auth service | Нет новой аутентификации при отказе; credentials не копируются в облако |
| Workspace, membership, профиль, saved view, заметки | Remote PostgreSQL schema bb_cloud | BFF cloud repository | Отключаются совместные функции; локальная публикация и reader не зависят от cloud |
| Blob bytes, research exports | S3-compatible archive | По исходным правилам | Не является прикладной БД; сохраняет собственную проверку целостности |

Профиль `course-demo` сохраняет PostgreSQL и SQLite на volume учебного серверного узла A. Dashboard/BFF доступны устройству B через один настроенный HTTPS origin; только gateway публикует необходимые web ports. Приватные ports DB, producer, signer и admin tooling в интернет не открываются. Общая PostgreSQL может находиться на узле A или у провайдера. Отдельные schema/roles/pools и migration/backup boundaries сохраняются при любом размещении; `bb_cloud` не подменяется SQLite, browser cache или таблицами протокола. Фактическую топологию указывают явно.

Для локальной разработки `cloud-enabled=false` разрешён, UI честно показывает недоступный контур. Course gate требует `cloud-enabled=true`, реальный endpoint, успешный cross-device сценарий и запись версии миграций. Нельзя подменять готовность cloud условием «порт localhost открыт».

Новые интерфейсы: `packages/db/cloud`, `packages/sdk/job-drafts`, `apps/demo-producer/http`, BFF modules `jobs` и `workspace`. Они не импортируются из pure protocol/scheduler. Публичный producer SDK сохраняет существующий формат envelope. Дополнительный producer API слушает приватную сеть и не доступен браузеру напрямую.

## 24.3. Локальная модель JobDraft

### 24.3.1. Поля и ограничения

| Поле | SQLite / API | Норма |
|---|---|---|
| draftId | TEXT UUID / UUID string | Генерируется сервером; неизменяемый PK |
| appId | BLOB32 / bytes32 | Только разрешённый appId конфигурации |
| producer, producerEpoch, streamId | BLOB20, TEXT uint64, BLOB32 | Выбор из разрешённых lane; клиент не передаёт signer key |
| jobId | TEXT / string | 1–64 ASCII bytes; формат `[A-Za-z0-9._:-]+`; уникален в управляемом локальном каталоге app среди drafts и business jobs |
| title | TEXT / string | 1–120 Unicode code points, максимум 480 UTF-8 bytes; только локальное пояснение |
| executorId | TEXT / string | 1–64 ASCII bytes, тот же безопасный формат идентификатора |
| taskDigest | BLOB32 / bytes32 | Хеш входного задания; ввод вручную или вычисление SHA-256 файла до 32 МиБ в браузере; фактические секретные входы не загружаются |
| requestedUnits | TEXT / canonical decimal string | Положительный uint64; demo quota по умолчанию 1..1000000000, точные проверки bigint |
| serviceClass | INTEGER / integer | 1, 2 или 3; только разрешённые grant классы |
| state | TEXT / enum | DRAFT или PUBLISHED; это состояние черновика, не chain finality |
| revision | INTEGER / decimal string | 1..2147483647; compare-and-swap; при исчерпании отказ REVISION_EXHAUSTED |
| createdBy, updatedBy | TEXT UUID | Local control userId, полученный из доверенного actor context |
| createdAt, updatedAt | TEXT UTC ISO8601 | Серверное время для UI/audit; не источник deadline scheduler |
| publishedEventId | NULL или BLOB32 / bytes32 | NULL только для DRAFT; устанавливается атомарно при publish |
| publishedAt | NULL или TEXT UTC | Время локального commit; не время Ethereum inclusion |

Использовать STRICT tables при поддержке закреплённой SQLite, WAL/FULL/foreign_keys по главе 07. Уникальность jobId охраняется единой локальной таблицей `job_identity_reservations(app_id,job_id,draft_id,business_id)` с UNIQUE(app_id,job_id); переход reservation из draft в business выполняется в publish transaction. Удаление DRAFT освобождает его reservation; опубликованный jobId повторно использовать нельзя. Для всех управляемых UI lane одного app используется один JobCatalog в этой SQLite. Это локальная граница уникальности, не глобальная гарантия между независимыми producer DB. Все reference producer пути создания JobCreated (UI, исходный demo workflow, seeds и генератор benchmark в этом каталоге) используют общий transaction helper и reservation. Миграция backfill выполняется из существующих business jobs и останавливается при конфликте. Внешним producer/отдельным benchmark DB задаются непересекающиеся jobId namespace через manifest/fixture; общий протокол не приобретает новой on-chain проверки глобального jobId. Actor IDs не имеют межбазового foreign key к control DB; проверяются BFF и передаются аутентифицированным служебным вызовом. Удаление/disable account не уничтожает историю автора.

Таблицы: `job_drafts`, `job_identity_reservations`, `job_command_receipts`, `job_draft_audit`; business_entities/outbox/producer_lanes остаются из главы 07. Индексы: `(app_id,state,updated_at,draft_id)`, `(app_id,created_by,draft_id)`, unique reservation и `(actor_id,idempotency_key)`. Max 10000 активных DRAFT на app; превышение — 409 DRAFT_QUOTA_EXCEEDED. Лимит предотвращает неограниченное накопление неопубликованных записей и не удаляет signed history.

### 24.3.2. Полный жизненный цикл

Create валидирует поля и grants, резервирует jobId, создаёт DRAFT revision=1 и receipt/audit в одной локальной транзакции. Read показывает persisted запись; обновление страницы и restart процесса не теряют её. Update выполняет CAS по expectedRevision; разрешены business поля, title, выбранная lane и class пока state=DRAFT. Любое изменение проходит те же проверки, что create; смена jobId атомарно меняет reservation. Поля state, owner IDs, timestamps и publishedEventId не доступны для PATCH.

DELETE выполняет **физический DELETE строки job_drafts и освобождение её draft reservation** при DRAFT и совпавшей revision. В отдельной сохраняемой audit/receipt записи остаются draftId, actor, операция, время и хеш безопасного change summary; полное удалённое содержимое черновика в ней не требуется. Это подтверждает настоящий D в CRUD и позволяет отличить потерянный ответ от повторного удаления. Signed events, outbox, business jobs, occurrences, inbox и research evidence не участвуют в cascade delete.

У PUBLISHED разрешены чтение и «Создать новый черновик на основе»: новый draftId, новый jobId, отсутствие publishedEventId, начальная revision. Изменение/удаление опубликованной строки возвращает 409 DRAFT_ALREADY_PUBLISHED. Отмена business job потребовала бы отдельного события и схемы; в BB-1 это не добавляется скрытым PATCH.

### 24.3.3. Publish transaction и повтор запроса

Пользователь видит preview точных payload fields, lane, app/domain и serviceClass, затем нажимает «Опубликовать». `title`, cloud profile и notes не входят в подписанный payload. Serializer один раз формирует JobCreated из jobId, executorId, taskDigest, requestedUnits по неизменённой схеме главы 03. Привязка schemaId/eventType=1 берётся из manifest. createdAtMs устанавливает producer; deadline появится только при durable intake publisher.

В SQLite `BEGIN IMMEDIATE` выполняются:

1. Проверка service identity/actor grants и `(actorId, Idempotency-Key)` receipt с хешем method/normalized path/validated body/expectedRevision/reason. Повтор того же запроса возвращает сохранённый результат; иной body под тем же ключом — 409 IDEMPOTENCY_KEY_MISMATCH.
2. Загрузка draft, сравнение revision, state=DRAFT, app/lane/signer manifest. Проверка outbox quota и возможности сохранить immutable bytes.
3. Резервирование следующего sequence существующего producer_lanes; вычисление payloadBytes, Event fields и eventId общим protocol package.
4. Insert business job и immutable outbox `PENDING_SIGNATURE`; обновление lane head и job reservation в business-owned состояние.
5. Перевод draft в PUBLISHED, запись publishedEventId/publishedAt, revision+1, audit и SUCCEEDED command receipt с результатом.
6. COMMIT; только после него HTTP response. Signer и отправка выполняются фоновыми workers из исходного outbox workflow.

До commit любой crash откатывает все шесть связанных записей. После commit отсутствие HTTP response не меняет eventId; повтор возвращает тот же eventId, а не новый sequence. Параллельные publish/delete/update сериализуются в локальной БД: победивший publish делает остальные мутации конфликтом, победивший delete оставляет publish 404. Второй publish с новым ключом для PUBLISHED получает 409 с alreadyPublishedEventId, если actor вправе читать его. Никакие SQL transaction locks не удерживаются при RPC/cloud/signing запросах.

HTTP 202 publish означает committed command/outbox, **не signature readiness, durable admission publisher или finality**. UI показывает раздельно «Зафиксировано локально», PENDING_SIGNATURE/READY_TO_SEND, admission, dispatch, inclusion и finality. Link на Explorer может временно показывать «Reader ещё не обнаружил событие», а не 404 с утверждением потери.

## 24.4. Контракт локального API и BFF

Owner/operator с `jobs:read` и разрешённым app читает все задания этого app; с `jobs:write` изменяет его DRAFT; `jobs:publish` дополнительно разрешает публикацию и конкретные producer/epoch/classes. Viewer получает только явно выданный jobs:read. Benchmark runner не получает jobs:write автоматически. createdBy — audit attribution, не обход app scope. Все grants ограничены исходным immutable producer manifest. Local UserCreate/UserPatch/UserView/SessionView расширить `jobGrants`: array максимум100 `{appId,producer,producerEpoch,streamIds,serviceClasses}`, streamIds максимум100, classes subset1/2/3. Empty/default grants запрещает jobs:publish; jobs scopes сами по себе не разрешают конкретную lane. Owner выдаёт только grants внутри своих app/admin полномочий и immutable manifest; production owner bootstrap задаёт отдельную явную конфигурацию. Изменение jobGrants повышает authRevision и отзывает прежние sessions; BFF/producer проверяют актуальную revision на mutation. Миграция существующих пользователей устанавливает пустой список, не выдаёт доступ автоматически. Service credential BFF может сузить, но не расширить user grant.

| Owning endpoint demo-producer | Request | Ответ после durable commit |
|---|---|---|
| GET `/v1/job-drafts?appId=...&state=...&limit=...` | Cursor page; поиск jobId/title, limit default 50 max 200 | 200 Page<JobDraftView>; никакого payload secret |
| POST `/v1/job-drafts` | Поля app/lane/job/title/executor/taskDigest/units/class | 201 `{draftId,revision,operationId,requestId}`; затем отдельный GET |
| GET `/v1/job-drafts/{draftId}` | app scope из записи | 200 `{draft,publicationStatus?,requestId}` |
| PATCH `/v1/job-drafts/{draftId}` | `{expectedRevision, changes:{...}, reason}`; непустой whitelist patch | 200 `{draftId,revision,operationId,requestId}`; затем отдельный GET |
| DELETE `/v1/job-drafts/{draftId}?expectedRevision=...` | `X-Operation-Reason` 1..500 chars | 200 `{deleted:true,draftId,operationId,requestId}` |
| POST `/v1/job-drafts/{draftId}/publish` | `{expectedRevision,reason}` | 202 `{draftId,eventId,outboxState,operationId,requestId}` |
| GET `/v1/job-commands/{operationId}` | actor/app scope | 200 persisted command outcome и текущая локальная publication projection |

Browser вызывает те же suffix под `/bff/v1/jobs/drafts`, `/bff/v1/jobs/drafts/{id}/publish` и `/bff/v1/jobs/commands/{operationId}`. BFF переводит только явно перечисленные routes; arbitrary service URL не принимается. Он проверяет session, Origin, CSRF, role/app scopes и передаёт authenticated actor context по внутреннему service credential. Получатель не принимает userId/role из обычного клиентского body/header; service credential и проверенные actor context связаны на внутреннем доверенном интерфейсе, недоступном браузеру. Общая security модель главы 10 остаётся обязательной.

Для опубликованной карточки BFF поддерживает `GET /bff/v1/jobs/drafts/{id}/consumer`. Нужны текущая сессия owner/operator/viewer, права `jobs:read`, `events:read`, `deliveries:read` и доступ к приложению черновика. BFF получает eventId из авторизованной карточки. Ответ содержит `state=NOT_CONFIGURED|WAITING|APPLIED`. При APPLIED consumer возвращает eventId, commitId, committedAt, sequence, текущее jobState и acknowledged из своей SQLite. Недоступность источника даёт 503. Карточка показывает квитанцию отдельно от статуса outbox, проверки reader и финальности вхождения. Команда «Обновить журнал» перечитывает все три источника.

Рабочая очередь получает список через `GET /bff/v1/jobs/queue` с фильтрами и cursor каталога. `mine=1` отбирает оформленные текущим пользователем задания до создания снимка. Actor определяется по сессии. BFF добавляет имена инициаторов и авторов последнего изменения в пределах приложения. Состояние получателя запрашивается только для событий авторизованной страницы, одним внутренним запросом. При отсутствии прав на квитанции клиент получает только локальный статус. Очередь различает недоступность источника, ожидание применения, локальное сохранение и подтверждённую доставку. Фоновое обновление видимой одностраничной очереди не продлевает время бездействия сессии.


Все mutations требуют UUID `Idempotency-Key`, UNIQUE(actorId,key) в данном owning store; canonical request digest включает HTTP method, normalized resource path, validated body, expectedRevision и reason. Повтор key на другом endpoint конфликтует. Receipts сохраняются в R1. `job_command_receipts` имеет operationId UUID PK, actorId, appId, draftId, key, requestHash, outcome, originalHttpStatus, sanitized result metadata и createdAt; хранит eventId/revision/deleted, не копию title/business payload. `expectedRevision` — строка. Exact replay возвращает первоначальный HTTP status и сохранённые outcome metadata с текущим requestId и `replayed:true`; содержимое draft читается отдельным авторизованным GET. Перед receipt/replay проверяются актуальные actor/app permissions; удаление ресурса не отменяет scope записи receipt. Повтор DELETE не создаёт новую audit запись. Create replay после последующего удаления отвечает сохранённым receipt с `resourceDeleted:true`, не воскрешает DRAFT. Повтор publish возвращает initial eventId и текущий outbox state отдельным полем; снимок initial response сохраняется в sanitized виде без draft body. После неизвестного outcome клиент сначала перечитывает operation или повторяет **тот же** key/body; новый key допустим только для новой команды.

List snapshots следуют bounded принципу главы 07: local `job_list_snapshots` и `job_list_snapshot_rows` фиксируют только metadata projection, principal/filter/sort, TTL 300 s, до 4 snapshots/principal, максимум 10000 строк и16MiB metadata на snapshot для любого state/filter, включая PUBLISHED; превышение даёт413 SNAPSHOT_TOO_LARGE с предложением уточнить фильтр, без тихого усечения; общий server memory не пропорционален payload history. Stable order updatedAt DESC,draftId ASC. Deleted rows не возвращаются через прямой GET; старый snapshot явно показывает `snapshotAt` и не служит основанием мутации без актуального GET/CAS.

Дополнительные ошибки: 400 INVALID_REVISION/INVALID_FILTER, 401/403, 404 DRAFT_NOT_FOUND (также cross-app недоступный ID), 409 REVISION_CONFLICT/DRAFT_ALREADY_PUBLISHED/JOB_ID_EXISTS/DRAFT_QUOTA_EXCEEDED/OUTBOX_QUOTA_EXCEEDED, 422 INVALID_DRAFT/MANIFEST_LANE_NOT_ALLOWED, 429 rate limit, 503 LOCAL_PRODUCER_UNAVAILABLE. Write timeout с неизвестным commit возвращает 503 OUTCOME_UNKNOWN и instruction перечитать receipt; не утверждает rollback. Full error envelope и redaction — глава 08.

## 24.5. Удалённая схема и права

Cloud schema `bb_cloud` не публикуется в Data API. `anon`/`authenticated` не получают grants к ней. Runtime role `bb_cloud_app` не является owner, superuser или BYPASSRLS; только нужные DML/SELECT/sequence grants. Отдельный migration role применяется вне обычного BFF runtime. RLS и app-level authorization проверяются независимо. RLS table owner bypass и default-deny описаны PostgreSQL [S39]; следовательно, тест под migration owner не подтверждает изоляцию runtime пользователя.

### 24.5.1. Сущности

| Таблица | Основные поля PostgreSQL | Ограничения и назначение |
|---|---|---|
| workspaces | id uuid PK, installation_id uuid, name text, revision integer, created_at/updated_at timestamptz | Один deployment может иметь несколько рабочих пространств; установка из deployment manifest |
| workspace_apps | workspace_id uuid FK, app_id bytea32 | PK(workspace_id,app_id); разрешённые app этой установки, меняет только provisioning command |
| memberships | workspace_id uuid FK, local_user_id uuid, status text, created_at timestamptz | PK(workspace_id,local_user_id); ACTIVE/DISABLED; не выдаёт local owner/scopes |
| profiles | workspace_id, local_user_id, display_name text, locale text, timezone text, revision integer, updated_at timestamptz | Composite FK к membership; без password/hash/key; locale ru/en, timezone валидный IANA identifier |
| saved_views | id uuid PK, workspace_id FK, owner_user_id uuid, chain_id numeric(78,0), registry bytea20, app_id bytea32, name text, view_kind text, filters jsonb, visibility text, revision integer, created_at/updated_at | Один app/context на view; composite FK(workspace_id,app_id) к workspace_apps; kind EVENTS/BENCHMARKS, visibility PRIVATE/WORKSPACE; filters strict schema и максимум8192UTF-8bytes |
| event_notes | id uuid PK, workspace_id FK, author_user_id uuid, chain_id numeric(78,0), registry bytea20, app_id/event_id bytea32, body text, revision integer, created_at/updated_at | Связь с chain context явная; eventId не FK в local reader, но write сверяет доступный reader event |
| operation_receipts | operation_id uuid PK, installation_id uuid, workspace_id uuid, app_id optional bytea32, actor_id uuid, idempotency_key uuid, request_hash bytea32, kind text, resource_id uuid, outcome text, original_http_status integer, result_meta jsonb, created_at | Unique(actor_id,idempotency_key); scope/outcome/ID/revision атомарны с изменением; result_meta не содержит note body/profile values/filter JSON |
| audit | id uuid, installation_id, workspace_id, app_id optional bytea32, actor_id, operation, resource_id, old_revision/new_revision, occurred_at, summary_hash | Append-only metadata; no raw note body, password, session, DSN |

Revision cloud integer 1..2147483647, API canonical decimal string, increment with CAS. JSON filters используют публичные разрешённые поля query API; сохранение view не даёт доступ к чужому app. Title/name 1..120 code points; note body 1..2000 code points и максимум 8000 UTF-8 bytes, отображается как plain text. Не принимаются HTML, executable Markdown, произвольные URL для fetch или скрытые запросы. Save filter очищает ephemeral cursor/snapshot/session/query tokens; его schemaVersion обязателен. Неизвестная версия отображается read-only с ошибкой совместимости, не интерпретируется случайным образом.

FK не пересекают local/cloud БД. Полный event context сохраняется рядом с note. Если reader временно не знает этот event, существующая note может быть прочитана авторизованным членом workspace как аннотация «Статус события сейчас недоступен»; она не получает зелёный verified badge. Создание новой event note требует наличия event metadata в reader и actor event/app scope; payload:read для body не выдаётся автоматически. Идентификатор app в заметке должен быть разрешённым пользователю и workspace configuration.

Индексы: memberships(local_user_id,status), saved_views(workspace_id,updated_at,id), saved_views(owner_user_id,visibility), event_notes(workspace_id,chain_id,registry,app_id,event_id,created_at,id), unique receipts. Quotas по умолчанию: 100 views/user/workspace, 10000 notes/workspace; превышение — 409 CLOUD_QUOTA_EXCEEDED. Р1 не включает self-service удаление workspace или произвольное управление его membership; owner provisioning описан ниже. DELETE views/notes физически удаляет mutable строку, оставляя audit/receipt без текста. Все create/delete, влияющие на quotas, получают transaction-level advisory lock общего namespace workspace/resource/user, затем проверяют count и выполняют DML в той же transaction; все writer paths используют одинаковый lock protocol, параллельный COUNT→INSERT без lock запрещён. Возможная hash collision lock key только сериализует лишние операции, не ослабляет проверку. Это не затрагивает immutable source events.

### 24.5.2. Authorization и transaction context

BFF проверяет local session и current grants на каждом cloud запросе; membership только ограничивает доступ, никогда не расширяет app/role scope. На одном взятом из pool соединении начинает транзакцию, задаёт `SET LOCAL` actor/installation/allowedAppIds/currentLocalRole/moderationWorkspaceId context через parameterized `set_config(..., true)`, проверяет active membership и выполняет DML с SQL parameters. RLS привязывает actor к этим значениям и фильтрует workspace. Context берётся из server auth, не из body. AllowedAppIds — пересечение актуальных local app grants и приложения установки; RLS дополнительно пересекает их с workspace_apps. Workspace owner здесь означает active member с текущей local рольюowner и разрешением администрировать этот workspace данной installation; отдельного скрытого remote owner role нет. Для обычного пользователя moderationWorkspaceId отсутствует. Remote SQL не читает local control DB: он доверяет аутентифицированному BFF как поставщику проверенного контекста, затем независимо ограничивает rows/grants. Отсутствующий/некорректный context даётdeny. После commit/rollback соединение возвращается pool без остаточного actor context; отсутствие контекста даёт zero rows/deny. Тест с чередованием двух actors на одном connection обязателен.

Для memberships политика SELECT разрешает actor читать только собственное членство; списки участников для owner при необходимости читает только provisioning component с отдельной scoped ролью, не self-recursive membership policy обычного pool. Проверка membership из policies прочих таблиц не должна рекурсивно вызывать собственную policy memberships. Write memberships/workspaces идёт через отдельную audited provisioning command с отдельной ролью и validation local owner. Runtime view/note role не имеет таких grants. Для CloudProvisioningService используется отдельный server-only credential `CLOUD_PROVISION_DATABASE_URL` и отдельный pool: role non-owner/NOBYPASSRLS, только минимальные INSERT/UPDATE на workspaces/workspace_apps/memberships/bootstrap profiles и INSERT audit/receipts. Его RLS требует validated current local owner context и правильную installation. Обычный runtime не может SET ROLE в provisioning/migration role; migration owner не доступен ни одному runtime pool. Наличие provisioning credentials не даёт браузеру новую роль. Все cloud routines имеют фиксированный search_path; SECURITY DEFINER не вводится для обхода правил без отдельного review и negative tests.

Матрица: active member читает shared WORKSPACE views и notes только в разрешённом app; PRIVATE view читает только owner_user_id; собственный view редактирует/удаляет автор; workspace owner может модерировать shared views/notes с reason и audit, но не читать чужой PRIVATE view. Event note автор редактирует/удаляет свою; просмотр чужой требует workspace membership и app grant. Profile редактирует только сам пользователь, owner может отключить membership через provisioning, не выдаёт себе profile password (паролей там нет). Direct ID lookup для чужого workspace возвращает 404 без count/info leak.

В RLS необходимо проверять WITH CHECK для INSERT/UPDATE, чтобы пользователь не перенёс строку в чужой workspace, не заменил owner/author и не повысил visibility без разрешения. Поля ownership/workspace/context immutable для существующей записи. Runtime SQL UPDATE grants выдаются только на разрешённые mutable columns (name/filters/visibility либо body, revision,updated_at); actor/workspace/context/author не имеют UPDATE grants. В BFF дополнительно используется whitelist UPDATE. Нельзя считать один WITH CHECK доказательством неизменности этих колонок. BFF также проверяет filters/event scope перед каждым применением; cloud DB не является security authority для local chain data.

### 24.5.3. Создание аккаунта и cloud profile

Сохраняется модель главы 08: public signup отсутствует, аккаунт создаёт owner через UI. Учебная инструкция показывает весь реализованный цикл: owner открывает Users, создаёт пользователя, задаёт role/app/scopes и начальный пароль, новый пользователь входит, меняет пароль и открывает свой профиль. Начальный пароль не включается в screenshots, trace или cloud record.

После локального создания пользователь получает cloud membership через **явную owner-команду** `POST /bff/v1/workspaces/{workspaceId}/memberships` с localUserId, reason и idempotency key. Это application provisioning route, не direct SQL из браузера. BFF сверяет существование active local account и права owner; выполняет remote membership/profile transaction. Отказ облака не откатывает созданный local account: UI показывает `Cloud provisioning pending/failed` и кнопку безопасного повтора с тем же ключом. Повтор не создаёт второй profile. Owner onboarding не подтверждается по факту существования локального пользователя без cloud membership.

В R1 disable local account немедленно блокирует BFF/session; отдельный cloud cleanup/reconcile помечает membership DISABLED. Даже при задержке remote cleanup доступ не сохраняется, поскольку browser не имеет прямых cloud credentials и BFF заново проверяет local account. Удалённые records сохраняют авторство. Между local и cloud не заявляется distributed ACID; есть два отдельных commit, idempotency и явный provisioning status.

### 24.5.4. Минимальная матрица SQL policies

| Таблица | SELECT/USING | INSERT/UPDATE WITH CHECK и grants |
|---|---|---|
| workspaces/workspace_apps | Installation match + active own membership; app rows дополнительно allowedAppIds | Только provisioning role/current local owner; app в конфигурации установки |
| memberships | Runtime читает только собственный active status в installation | Только scoped provisioning role, не обычный CRUD pool |
| profiles | Только свой profile и active membership | Собственные допустимые fields, scope/author immutable; bootstrap через provisioning |
| saved_views | Installation + membership + allowed app/context; PRIVATE только author, WORKSPACE доступен member | Create owner=actor; edit/delete автор или разрешённая owner moderation только WORKSPACE; immutable columns не имеют UPDATE grants |
| event_notes | Installation + membership + allowed app; источник note не даёт доступ к payload | Author=actor на INSERT; edit/delete author или scoped owner moderation; context/author immutable |
| operation_receipts | Actor либо scoped diagnostic owner, текущие membership/app/installation permissions | Только INSERT внутри business transaction; UPDATE/DELETE/TRUNCATE runtime запрещены |
| audit | Scoped owner и redacted metadata в своей installation/workspace/app | Только INSERT; UPDATE/DELETE/TRUNCATE runtime/provisioning запрещены |

Для note/receipt/audit app scope сохраняется в нормализованном поле, не выводится из удалённого ресурса. Служебная запись profile/provisioning без app видна только actor/соответствующему scoped owner. Все policies тестировать настоящей runtime ролью, включая отсутствие context, `WITH CHECK`, прямые IDs и общий pool connection. Роли не получают TRUNCATE/DDL/SET ROLE обходов.

## 24.6. Cloud API, видимость изменений и конфликты

Все перечисленные routes принадлежат BFF `/bff/v1`; cookie session, Origin/CSRF и RBAC обязательны. Cloud writes не принимают API key вместо обычной пользовательской сессии. SchemaValidator отвергает unknown properties. Mutation key UUID, request hash, CAS и receipt хранятся **в той же удалённой транзакции**, что DML.

| Endpoint | Поведение |
|---|---|
| GET `/workspaces` | Только доступные actor workspace; без чужих counts |
| GET `/workspaces/{w}/profile` | Текущий profile, membership status, revision, serverTimestamp |
| PATCH `/workspaces/{w}/profile` | expectedRevision + displayName/locale/timezone; атомарный remote commit |
| GET/POST `/workspaces/{w}/views` | Список разрешённых views либо создание нового typed filter |
| GET/PATCH/DELETE `/workspaces/{w}/views/{id}` | Scope + авторство + CAS; DELETE expectedRevision query/reason header как local API |
| GET/POST `/workspaces/{w}/notes` | Фильтр chain/registry/app/event; создание plain text note |
| GET/PATCH/DELETE `/workspaces/{w}/notes/{id}` | Читать/изменять/удалять в разрешённом scope |
| POST `/workspaces/{w}/memberships` | Только local owner, audited provisioning; не расширяет local grants |
| GET `/cloud-operations/{operationId}` | Outcome для actor/owner по scope, без DSN/secret |
| GET `/cloud-health` | Доступный текущему actor безопасный статус cloud dependency, без credentials/endpoint password |

Создание view/note возвращает201, изменение/удаление200 только после remote commit. Profile update200. Mutation result — `{resourceId,revision?,deleted?,operationId,requestId}`: только безопасные metadata. Полное содержимое view/note/profile читается отдельным GET с текущей авторизацией; в command receipt оно не копируется. Repeated key/body возвращает receipt, иной body —409 IDEMPOTENCY_KEY_MISMATCH. Hash включает method/path/validated body/revision/reason. До lookup/replay проверяются текущая active local identity, membership, installation/app scope и принадлежность операции actor; owner diagnostic access ограничен тем же workspace/app и metadata. Для двух одновременных запросов один commit создаёт receipt; unique-key loser откатывает всю transaction, перечитывает committed receipt в новой, сравнивает hash и возвращает его outcome. Необработанный duplicate constraint500 не допускается. Повтор после удаления отвечает metadata с `resourceDeleted:true`, не восстанавливает текст/строку. GET не повторяет side effect. Неопределённый outcome после потери соединения в COMMIT — 503 OUTCOME_UNKNOWN; UI повторяет тот же ключ, а сервер сначала ищет receipt в новой транзакции. Ответ 503 не используется как доказательство отсутствия изменения.

PATCH/DELETE требует expectedRevision. Два устройства меняют revision=5: одно получает6, другое409 REVISION_CONFLICT и безопасную текущую revision. UI сохраняет несохранённый текст в памяти, предлагает перечитать/сравнить/повторить осознанно. Автоматический last-write-wins и скрытая перезапись запрещены. Новый POST при timeout не получает новый UUID автоматически. Browser/offline localStorage не используется как якобы успешное сохранение cloud.

Cloud lists используют stable keyset `(updated_at,id)` с opaque signed cursor, привязанным к actor/workspace/filter; для совместного mutable списка UI при refresh начинает с первой страницы и не обещает неизменяемый historical snapshot. Это явное исключение из materialized snapshots локальных event/history API: данный API документирует read-committed live list, `consistency=LIVE` и возможное изменение состава между страницами; UI дедуплицирует по id и не вычисляет научные агрегаты по этому списку. Limit default50/max200, сортировка фиксирована. Если нужна консистентная выгрузка, отдельный export job фиксирует remote snapshot в одной транзакции; такой экспорт P2 и не имитируется браузером.

Refresh кнопка всегда выполняет remote read с `Cache-Control: no-store`. Активное workspace окно перечитывает metadata не чаще раза в 5 s; background tab пауза/редкий polling. Проектная цель видимости: при исправной сети и доступном BFF успешное изменение отображается вторым активным устройством после ручного refresh либо автоматически не позднее следующего успешного poll; измеряемый target ≤10 s на учебном стенде. Это SLO проверки, не гарантия провайдера. SSE/Realtimeservice не нужны для выполнения требования.

Cloud connect/query/statement timeouts: 5 s/5 s/5 s; total HTTP deadline10 s, pool max5 per BFF instance по умолчанию. Retries только bounded reads или exact idempotent command, full jitter1..10s максимум3attempts, затем visible error. Запросы не удерживают local SQL transaction во время cloud ожидания. Длина mutation JSON ≤32768 bytes, view filters ≤8192, note ≤8000. Rate default30writes/min/user/workspace с429, без изменения основных intake quotas.

## 24.7. TLS, secrets, эксплуатация и отказ

Для постоянного BFF выбрать direct SQL connection при доступном network family или session pooler, зафиксированный квалификацией провайдера. Настроить verification CA и hostname эквивалентно verify-full; `rejectUnauthorized:false` и silent downgrade plaintext запрещены. Конкретные driver options сверяются с pinned Node/Postgres driver и положительным/отрицательным TLS тестом. Runtime role пароли, migration DSN и trusted CA доступны только server secrets; не в NEXT_PUBLIC, JS bundle, screenshots, manifests или ZIP отчёта. [S38–S39](20_SOURCES.md) объясняют различие TLS encryption и проверки сервера.

Конфигурация:

| Параметр | Значение по умолчанию / правило |
|---|---|
| CLOUD_ENABLED | false для offline dev, true обязательно course-demo |
| CLOUD_PROVIDER | supabase-postgres; другое значение требует ADR и тех же tests |
| CLOUD_DATABASE_URL | Secret runtime role connection; не выводить в лог |
| CLOUD_MIGRATION_DATABASE_URL | Secret отдельной deployment команды; не монтировать в runtime |
| CLOUD_PROVISION_DATABASE_URL | Отдельный ограниченный server-only credential CloudProvisioningService; не migration owner |
| CLOUD_TLS_CA_FILE | Проверенный CA bundle; fingerprint в защищённом deployment record |
| CLOUD_POOL_MAX | 5, сумма всех replicas входит в проверенный provider connection budget |
| CLOUD_CONNECT_TIMEOUT_MS / CLOUD_STATEMENT_TIMEOUT_MS | 5000 / 5000 |
| CLOUD_HTTP_TIMEOUT_MS | 10000 |
| CLOUD_POLL_INTERVAL_MS | 5000 для active page |
| CLOUD_INSTALLATION_ID | UUID установки, стабильный при restore, отдельный у test/prod-like |
| COURSE_DEMO_ORIGIN | Один HTTPS origin; allowed origins exact allowlist |
| JOB_DRAFT_MAX_PER_APP | 10000 |
| JOB_DRAFT_BODY_MAX_BYTES | 16384 |

Health отдельно показывает `cloudDependency=AVAILABLE/UNAVAILABLE/DEGRADED` и lastSuccessAt; cloud failure не останавливает publisher dispatch/reconciliation, independent reader или локальное применение consumer. Общая readiness BFF отвечает за способность безопасно обслуживать основные routes; для course readiness есть отдельный check всех обязательных функций. UI не показывает один общий зелёный статус для отказавшего cloud.

При outage существующий экран может показать последний snapshot с явными stale/time, но editable controls не рисуют успех; unsaved fields удерживаются только в текущей памяти формы. После восстановления пользователь повторяет command или refresh. Нет двусторонней offline sync и conflict-free replicated drafts в R1. Local JobDraft можно продолжать использовать при доступных local services и ранее авторизованной либо новой local session; cloud недоступность не меняет signature/finality/budget.

Миграции bb_cloud имеют собственный ledger/checksum, run отдельно от local migrations, с проверкой предыдущей схемы и grants/RLS. Для demo предусмотрен pre-defense backup: schema + cloud mutable rows через поддержанный pg_dump/логический export, без runtime credentials. Quotas/provider retention/PITR фиксируются по реально выбранному плану; PITR не обещается без проверки. Restore drill использует отдельный workspace/project, проверяет revision/idempotency/membership и изоляцию local identities. Для R1 принять общий target backup RPO≤24h/RTO≤4h как требование испытания, а не подтверждённую услугу тарифа.

Метрики без высококардинальных labels: cloud requests/errors/latency по operation class, pool wait, last successful remote commit, provisioning failures, conflicts, draft counts/command failures. userId/note body/DSN не labels. Audit содержит requestId/operationId/actor/resource/revision. Cloud outage runbook включается в главу15; secrets rotation проверяет reconnect и не меняет event keys/domain.

## 24.8. UI и доказательство самостоятельных экранов

| Route | Функция | Основной результат |
|---|---|---|
| `/jobs` | Список, фильтры, создать черновик | Persisted local сущность с понятным статусом |
| `/jobs/new` | Самостоятельная форма создания | Validation и201, переход в детальную страницу |
| `/jobs/{draftId}` | Чтение, редактирование, удалить DRAFT, publish preview/action | Полный CRUD и immutable publication link |
| `/streams` | Политика и lane state | Существующий полный workflow из11 |
| `/events` и `/events/{eventId}` | Explorer/recovery, разные state axes | Независимая проверка и анализ history |
| `/benchmarks` и `/benchmarks/{runId}` | Реальные R1 runs/results/export | Воспроизводимые исследования |
| `/workspace` | Профиль, shared views, cloud connection/last sync | Remote persistence и cross-device изменения |
| `/users` | Owner создание account и cloud membership | Полный реализованный цикл onboarding |
| `/login` | Аутентификация и переход в разрешённую область | Session, смена initial password через account settings |

Modal подтверждения удаления или publish не считается отдельным экраном. R1 включает все перечисленные функции по ролям; критерий «≥3» — нижняя граница, не потолок. Существующие sections не удаляются. Bench shell в промежуточном P0 не удовлетворяет приёмке работоспособного Benchmark Lab R1 и не предъявляется как готовая функция.

CRUD путь: `/jobs` → «Создать» → заполнить → «Сохранить» → persisted detail → «Изменить» → «Сохранить» → reload/restart proof → «Удалить черновик» → review reason/confirmation → список без записи. Отдельный второй draft публикуется; показать заблокированные edit/delete, stable eventId, поступление в Explorer и finalized consumer projection. Все действия доступны кнопками/ссылками; ввод URL вручную не требуется.

Cloud путь: owner создал member → member login на устройстве A → profile/view/note save → receipt/revision → устройство B с тем же или разрешённым вторым account refresh → те же id/value/revision. Затем конкурентный edit показывает409; browser caches очищаются и data остаётся. Для подтверждения топологии фиксируются server deployment reference (или provider project), migration revision и роли двух физических машин; экран с INSERT SQL не заменяет пользовательский путь. Если факт предоставлен владельцем, evidence прямо помечается `USER_CONFIRMED`, отдельно от нового измерения.

## 24.9. Нормативные требования APP и CLOUD

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-APP-001 | Реализовать значимую JobDraft в SQLite producer с полями, constraints и persistence §24.3 | P1 | T-APP-001, schema review |
| REQ-APP-002 | Полный Create/Read/Update/Delete доступен через реальные UI routes и API | P1 | T-APP-002, screenshot flow |
| REQ-APP-003 | DELETE физически удаляет только DRAFT; signed/business/outbox history сохраняется | P1 | T-APP-003, SQL evidence без ручной подмены UI |
| REQ-APP-004 | Revision/CAS защищает изменения от конкурентной перезаписи | P1 | T-APP-004 |
| REQ-APP-005 | JobId reservation уникален среди drafts и опубликованных business jobs в управляемом локальном каталоге app | P1 | T-APP-005 |
| REQ-APP-006 | Publish атомарно фиксирует business, outbox, lane head, draft state и receipt | P1 | T-APP-006, crash boundaries |
| REQ-APP-007 | Publish/retry сохраняет exact BB-1 Event identity и не подписывает title/cloud data | P1 | T-APP-007, original protocol vectors |
| REQ-APP-008 | Все mutations используют persisted idempotency receipts и не воскрешают удалённый draft | P1 | T-APP-008 |
| REQ-APP-009 | PUBLISHED edit/delete отвергаются; clone создаёт новый jobId/draftId | P1 | T-APP-003, T-APP-005 |
| REQ-APP-010 | Local draft API закрыт от прямого browser/internet и проверяет trusted actor/app scopes | P1 | T-APP-009 |
| REQ-APP-011 | UI различает local commit, signature, admission, inclusion и finality | P1 | T-APP-010 |
| REQ-APP-012 | Local CRUD функционирует без cloud dependency при исправных local services | P1 | T-APP-011 |
| REQ-APP-013 | Формы имеют server validation, resource bounds, safe errors и сохранение unsaved полей | P1 | T-APP-012 |
| REQ-APP-014 | Подготовить миграции/backup для drafts, reservations, receipts и audit | P1 | T-APP-001, T-APP-006, restore review |
| REQ-APP-015 | Реализовать полный owner-provisioned account onboarding в UI и инструкции | P1 | T-APP-009, T-COURSE-005 |
| REQ-APP-016 | Сохранять все исходные UI sections и добавить самостоятельные jobs/workspace/user routes | P1 | T-COURSE-009, T-APP-002 |
| REQ-APP-017 | Успешный HTTP response следует commit; UNKNOWN outcome не объявляется rollback | P1 | T-APP-006, T-APP-008 |
| REQ-APP-018 | Сделать безопасный end-to-end путь draft→signed event→reader→consumer с фактическим evidence | P1 | T-APP-007, T-APP-010, T-COURSE-010 |
| REQ-CLOUD-001 | Course deployment использует реальную общую PostgreSQL через BFF; отдельные schema/roles от protocol DB/RPC/S3, допустимо совместное размещение БД и сервера на машине A при клиенте B | P1 | T-CLOUD-001 |
| REQ-CLOUD-002 | Реализовать workspaces/memberships/profiles/saved_views/event_notes/receipts/audit | P1 | T-CLOUD-002, migration/schema review |
| REQ-CLOUD-003 | BFF использует TLS с CA/hostname verification и least-privilege server role | P1 | T-CLOUD-003 |
| REQ-CLOUD-004 | RLS и BFF ограничивают actor/workspace/app; runtime не owner/BYPASSRLS | P1 | T-CLOUD-004 |
| REQ-CLOUD-005 | Pool transaction context не переносит identity между запросами | P1 | T-CLOUD-005 |
| REQ-CLOUD-006 | Cloud writes/receipts commit атомарно, повтор key/body безопасен при timeout | P1 | T-CLOUD-006 |
| REQ-CLOUD-007 | Revision/CAS возвращает409 при конкурентном edit/delete без last-write-wins | P1 | T-CLOUD-007 |
| REQ-CLOUD-008 | Profile/view/note изменения читаются вторым устройством из remote DB | P1 | T-CLOUD-008, T-COURSE-011 |
| REQ-CLOUD-009 | Cloud outage виден и не блокирует local protocol/reconciliation/consumer | P1 | T-CLOUD-009 |
| REQ-CLOUD-010 | Cloud metadata не устанавливает chain canonicality, validity или consumer position | P1 | T-CLOUD-010 |
| REQ-CLOUD-011 | Saved filters имеют typed schema и не расширяют data/payload scope | P1 | T-CLOUD-004, T-CLOUD-010 |
| REQ-CLOUD-012 | Note text отображается как plain text; удаление не затрагивает signed events | P1 | T-CLOUD-010 |
| REQ-CLOUD-013 | Credentials/DSN/passwords не попадают в browser bundle, logs и учебные артефакты | P1 | T-CLOUD-003, T-CLOUD-012 |
| REQ-CLOUD-014 | Local account и cloud provisioning явно разделены; partial failure имеет safe retry | P1 | T-CLOUD-011 |
| REQ-CLOUD-015 | Миграции и restore remote данных проверяются отдельно от local DB | P1 | T-CLOUD-002, T-CLOUD-012 |
| REQ-CLOUD-016 | Course origin доступен двум устройствам через HTTPS, приватные сервисы закрыты | P1 | T-CLOUD-008, deployment review |
| REQ-CLOUD-017 | Quotas/timeouts/polling/health/recovery следуют §24.6–24.7 и измеряются | P1 | T-CLOUD-009, T-CLOUD-012 |
| REQ-CLOUD-018 | Evidence содержит реальные remote persistence и device observations без вымышленных результатов | P1 | T-CLOUD-001, T-CLOUD-008, T-COURSE-011 |

## 24.10. Опциональный обученный AI-модуль

AI не требуется для базовых100 баллов и не заменяет пункты rubric [COURSE-2026, с.9,20–21]. EWMA/EDF/DRR не объявляются обученной моделью. Разработка с помощью coding assistant не является продуктовой AI-интеграцией.

Отдельный P2 ticket BB-209 может реализовать **AI explanation of benchmark results**: пользователь выбирает завершённый run и просит объяснить наблюдаемые компромиссы. На сервер отправляется только allowlisted агрегат с units, run/config hash, N, missing/failed counts, reference metric IDs и явно заданным вопросом. Endpoint не имеет signer/SQL-write/cloud-admin/RPC-send tools. Outputs — текст, references на предоставленные metrics и список ограничений; структурная validation отвергает неизвестные metric IDs. В интерфейсе видны model/provider/version, prompt template hash, generatedAt, cost/timeout и label машинного объяснения.

Настоящая обученная модель или внешний AI API квалифицируется отдельным manifest, с runtime secret вне браузера и rate/budget cap. Provider outage оставляет deterministic report доступным. Произвольные note/payload inputs не интерпретируются как инструкции или tool calls. Ответ может ошибаться; численные выводы сверяются с исходными агрегатами, отсутствующие измерения не достраиваются. Модель не меняет policy, fees, бюджет, подписи, VALID/FINALIZED и cursor; не дописывает отчёт от лица автора как будто провела эксперимент.

Если модуль выбран, добавить actual API/input/output tests, manual grounding review, screenshots и раздел инструкции, включить реализацию в code appendix. Если не выбран, capability=false и отсутствие AI-бонуса фиксируются честно; это не основание вычёркивать обязательную исследовательскую часть или критерии. Пользователь не обязан утверждать неизвестный provider сейчас: решение P2 не входит в обязательный R1.
