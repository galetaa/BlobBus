# 07. Модель данных, транзакции и миграции

Версия: **1.1.0**. Статус: нормативное ТЗ будущей реализации BB-1. Общие определения: [SPEC_BASELINE](../SPEC_BASELINE.md). Смежные разделы: [протокол](03_PROTOCOL.md), [доставка и восстановление](06_DELIVERY_AND_RECOVERY.md), [API](08_API.md), [сервисы и SDK](09_SERVICES_AND_SDK.md), [безопасность](10_SECURITY.md), [эксплуатация](14_DEVOPS.md).

Термины «должен», «запрещено», «обязательно» обозначают проверяемые требования. Имена таблиц и полей ниже задают логическую модель; изменение физического имени допустимо только с сохранением словаря соответствий в миграции. Сокращение `context` означает точный набор `chainId + registry + appId`, а не окружение приложения. Сведения о стоимости, нагрузке и сроках в этом документе являются проектными требованиями, а не результатами измерений.

## 7.1. Владение данными и границы

Используются независимые схемы PostgreSQL `publisher`, `reader`, `control`. Каждому процессу выдается отдельная роль с минимальными правами. В локальном Compose допустим один экземпляр PostgreSQL; схема не дает гарантии независимости отказов. Reader восстанавливается из Ethereum, разрешенной конфигурации и архива, не из таблиц publisher. Между схемами publisher и reader запрещены foreign key, view, trigger, DB link и прямые SQL-запросы. Копирование принятой конфигурации выполняется через versioned configuration/API с проверкой digest. Consumer имеет свою SQLite БД и не получает SQL-доступ к reader.

| Владелец | Авторитетные данные | Производные данные |
|---|---|---|
| Producer | Mutable JobDraft до публикации, бизнес-изменение, последовательность lane, immutable outbox digest и последующая подпись | Попытки HTTP-доставки, наблюдаемый статус публикации |
| Publisher | Принятие в durable очередь, policy admission, reservations, подписанные tx, nonce ledger | Представление результатов reader, scheduler diagnostics |
| Reader | Наблюдения цепочки, bytes/evidence проверки, occurrences, checkpoints | Проекции lane, доступность, delivery leases, API-представления |
| Consumer | Inbox, бизнес-состояние, локальная непрерывная позиция | Broker ACK receipts, диагностические метрики |
| Control | История допустимых конфигураций, scopes, audit | Health и агрегированные представления |
| Архив | Проверенные bytes и манифесты с hash/context | Кэш индексных метаданных; не источник canonicality |
| Cloud workspace | Remote PostgreSQL profiles, memberships, saved views, notes, receipts | User annotations и preferences; не источник signature/finality/cursor |

Наличие события в БД publisher не означает его публикацию. Наличие log в Ethereum не означает корректность batch. Наличие bytes в архиве не означает принадлежность canonical finalized chain. Эти утверждения выводятся только из соответствующих проверок.

## 7.2. Типы, идентификаторы и кодирование

### 7.2.1. PostgreSQL

В миграциях создаются домены либо эквивалентные `CHECK` constraints. Использование `bigint` для произвольного `uint64` запрещено: верхняя половина диапазона в него не помещается. Денежные значения и Ethereum nonce не проходят через floating point.

```sql
CREATE DOMAIN bb_uint64 AS numeric(20,0)
  CHECK (VALUE >= 0 AND VALUE <= 18446744073709551615);
CREATE DOMAIN bb_uint256 AS numeric(78,0)
  CHECK (VALUE >= 0 AND VALUE <=
    115792089237316195423570985008687907853269984665640564039457584007913129639935);
CREATE DOMAIN bb_bytes32 AS bytea CHECK (octet_length(VALUE) = 32);
CREATE DOMAIN bb_address AS bytea CHECK (octet_length(VALUE) = 20);
CREATE DOMAIN bb_signature65 AS bytea CHECK (octet_length(VALUE) = 65);
```

Домены размещаются отдельно в каждой схеме либо в read-only общей схеме типов; общий доступ к типам не означает доступ к данным. SQL ниже сокращает квалификаторы схем. API преобразует bytes в lowercase `0x` hex; driver возвращает numeric строкой, TypeScript преобразует ее в `bigint` лишь внутри вычислительного кода. Нельзя включать parser, преобразующий все numeric в `number`.

| Значение | Хранение | Правило |
|---|---|---|
| `chain_id` | `bb_uint256` | Положительное значение выбранной сети |
| `producer_epoch`, `sequence`, `created_at_ms` | `bb_uint64` | Для event sequence ≥ 1; timestamp не дедлайн |
| `event_id`, `payload_hash`, `previous_event_id`, `schema_id` | `bb_bytes32` | Неизменяемые протокольные bytes |
| `event_type` | `bigint CHECK (0 <= x AND x <= 4294967295)` | Соответствует uint32 |
| `service_class` | `smallint CHECK (x IN (1,2,3))` | BB-1 policy допускает только три класса |
| Payload из допустимого intake/outbox | `bytea`, semantic bound≤8192 | Пустота дополнительно проверяется схемой |
| Raw decoded reader payload/signature | `bytea`, hard bound≤126972 каждого bytes-поля | В сумме уже bounded canonical batch; record8193/64 сохраняется как INVALID evidence |
| Время сервиса | `timestamptz` | UTC, источник — часы БД; в JSON RFC 3339 |
| Внутренний ID | `uuid` | Непротокольный идентификатор; не заменяет eventId |
| Порядок вставки | `bigint GENERATED ... AS IDENTITY` | Внутренний keyset; наружу decimal string |
| Цена, reserve, actual cost | `bb_uint256` | Целое число wei |
| Версия конфигурации | `integer > 0` + `bb_bytes32` digest | Номер удобен человеку, digest проверяет содержимое |

`lane_pk` — внутренний UUID конкретного сервиса. Переносимый `laneId` хранится дополнительно как `lane_id bb_bytes32` и вычисляется единственным protocol codec: `keccak256(abi.encode(chainId,registry,appId,producer,uint64(producerEpoch),streamId))`. Между сервисами передаются этот laneId и полный `LaneKey`; нельзя сравнивать внутренние UUID разных сервисов. Формулы laneId/eventId/schemaId определены [03_PROTOCOL](03_PROTOCOL.md); SQL не реализует собственную замену codec/EIP-712. SchemaId — keccak256 exact UTF-8 schema bytes с LF, завершающим LF и без BOM; manifest также хранит SHA-256 исходного файла.

### 7.2.2. SQLite

Demo-БД открываются с `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`; значения PRAGMA проверяются после открытия. Используются STRICT-таблицы там, где это поддерживает закрепленная версия SQLite. `uint64` и `uint256` сохраняются как **канонические десятичные TEXT** без знака и ведущих нулей, кроме самого `0`. Сравнение диапазонов выполняется через проверяющий TypeScript-код с `bigint`; для SQL-сортировки последовательностей хранится дополнительный `sequence_sort TEXT` длиной 20, дополненный нулями слева. Для chainId дополнительная сортировка не нужна.

Не использовать `CAST(sequence AS INTEGER)`, арифметику SQLite над большими счетчиками или JSON number. `sequence_sort` вычисляется единственной функцией codec и сверяется при чтении/миграции. Binary digest хранится BLOB фиксированной длины. Счетчики локальных retry, версии и размеры остаются INTEGER в проверяемом диапазоне. Резервное копирование живой SQLite производится через backup API; копирование только `.db` при активном WAL запрещено.

## 7.3. Общие неизменяемые сущности

Publisher и reader имеют собственные экземпляры логической модели событий. Физическое объединение их таблиц запрещено.

| Таблица | Основные поля | Ключи и назначение |
|---|---|---|
| `contexts` | id, chain_id, registry, app_id, deployment_start_block, protocol_version | UNIQUE(chain_id, registry, app_id); registry/app не нулевые |
| `policy_versions` | context_id, version, config_digest, document, validated_at, activated_at, created_by | PK(context_id, version); после validate append-only; digest не меняется |
| `policy_drafts` / `policy_draft_revisions` | context_id, proposed_version, base_version, revision, document, status, actor/reason | Draft mutable до validate; все revisions append-only; activation только immutable validated version |
| `producer_grants` | context_id, manifest_version, producer, producer_epoch, grants_document | PK(context_id, manifest_version, producer, producer_epoch); историческая разрешенность |
| `schemas` | context_id, schema_id, format, bytes, digest, max_payload_bytes | PK(context_id, schema_id); содержимое неизменяемо |
| `lanes` | id (внутренний lane_pk), lane_id, context_id, producer, producer_epoch, stream_id | UNIQUE(lane_id); UNIQUE(context_id, producer, producer_epoch, stream_id) |
| `event_contents` | context_id, event_id, lane_pk, sequence, previous_event_id, schema_id, event_type, created_at_ms, service_class, payload_hash, payload, first_seen_at, ingest_id | PK(context_id,event_id); все подписанные поля immutable; UNIQUE(context_id,event_id,lane_pk,sequence) для составных ссылок |
| `event_signatures` | id, context_id, event_id, signature_hash, signature (raw bounded bytea), crypto_result, verifier_version, checked_at, source_ref | UNIQUE(context_id,event_id,signature_hash); crypto_result=VALID требует length65; подпись не является eventId |
| `event_validation` | context_id, event_id, verification, reason_codes, schema_result, authorization_result, manifest_version, revision, checked_at | Текущая проверяемая проекция; история отдельно |
| `lane_positions` | lane_pk, sequence, first_authentic_event_id, disputed, first_seen_at | PK(lane_pk,sequence); позиция, а не единственное допустимое содержимое |
| `position_candidates` | lane_pk, sequence, context_id, event_id, authentic_at | PK(lane_pk,sequence,event_id); хранит обе подлинные версии |
| `conflict_evidence` | id, lane_pk, sequence, kind, event_a, signature_a_id, event_b, signature_b_id, detected_at, source_ref | kind SAME_POSITION/PREDECESSOR_MISMATCH; UNIQUE(lane_pk,sequence,kind,ordered_pair); append-only |
| `state_history` | entity_kind, entity_id, revision, from_state, to_state, reason_code, recorded_at, evidence_ref | UNIQUE(entity_kind,entity_id,revision); проверяемый переход |

`event_contents` **не имеет** ограничения UNIQUE(lane_pk,sequence): оно уничтожило бы возможность сохранить equivocation. `lane_positions.first_authentic_event_id` — первая наблюдавшаяся подлинная версия, не решение, что она истинна. При споре автоматический выбор победителя запрещен.

signature_hash равен keccak256 exact raw signature bytes и служит только идентификатором evidence, не eventId. Один digest может иметь несколько корректных ECDSA-подписей. Каждая новая подпись проверяется; проверенный duplicate остается одним событием. Нельзя переписать хорошую подпись поврежденной повторной отправкой. Запись с неверной подписью не резервирует позицию и не создает conflict. Основание equivocation: правильный domain, допустимые lane/producer/epoch, две подлинные подписи и разные eventId на одной позиции. Даже если бизнес-payload одной версии не проходит схему, подлинное противоречие сохраняется: схема не должна скрывать equivocation.

Если подлинный successor ссылается на иной digest, чем уже известный подлинный predecessor соседней позиции, сохраняется PREDECESSOR_MISMATCH evidence с обеими подписями; lane получает CONFLICT. Пока predecessor неизвестен, это GAP, а не доказанный конфликт.

Canonical ABI record с payload8193 bytes либо signature64 bytes сохраняется как individual INVALID, если весь batch остается bounded и canonical. Поэтому raw reader storage не имеет общего SQL CHECK payload≤8192/signature=65: эти пределы обязательны для intake и статуса VALID, но не для evidence плохого record. Bounded decode удерживает общий batch≤126972 и проверяет ABI representation до извлечения.

Malformed ABI, неверные context/count/length всего batch дают `STRUCTURE_INVALID`: reader сохраняет publication и diagnostic evidence, но не извлекает из недоверенной структуры применяемые события. При корректной структуре ошибки signature/schema/authorization относятся к отдельным records; другие независимые lane могут продолжать обработку. Одинаковый hash с несовпадающими сохраненными bytes вызывает аварийный `CONTENT_HASH_COLLISION_OR_CORRUPTION`, а не overwrite.

### Индексы общего слоя

Обязательны `(lane_pk, sequence)`, `(context_id, ingest_id)`, `(context_id, producer, producer_epoch, stream_id)` для lanes, `(context_id,event_id)` для evidence и `(entity_kind,entity_id,revision DESC)` для истории. BLOB/payload не включаются в covering indexes. Поиск и сортировка подписанных полей используют нормализованные binary/numeric значения, не JSONPath по произвольным документам.

## 7.4. Publisher: очередь, batch, транзакции и деньги

| Таблица | Поля и ограничения | Индексы/жизненный цикл |
|---|---|---|
| `admission_counters` | context_id; global_count; revision | PK(context_id); глобальный счетчик очереди не best-effort cache |
| `producer_counters` | context_id,producer; queued_count; urgency_tokens; refill_at; revision | PK(context_id,producer); все lane одного producer разделяют quota |
| `queue_items` | context_id,event_id; accepted_at; deadline_at; policy_version; admission_size; state; batch_id nullable; not_before; revision | PK(context_id,event_id); `(state,not_before,deadline_at)`; `(lane_pk,sequence)` через projection; неизменяемые accepted_at/deadline |
| `lane_admission_state` | lane_pk; contiguous_known_sequence; contiguous_known_event_id; blocked_reason; revision | Сериализует прием внутри lane |
| `producer_scheduler_state` | context_id,producer; deficit_bytes; quantum; last_round; reserved_credit; revision | Одна доля на producer, не на stream; integer bytes |
| `batches` | id; context_id; batch_hash; codec_version; transport; batch_bytes; byte_length; message_count; created_at; immutable_digest | length 1..126972, count 1..256; exact bytes фиксируются до подписи |
| `batch_members` | batch_id; record_index; context_id,event_id; signature_id; attribution_bytes; service_debit_bytes; selection_class | PK(batch_id,record_index); UNIQUE(batch_id,event_id); порядок 0..count−1 |
| `batch_reservations` | batch_id; event_id; scheduler_credit; budget_reserve_wei; status; policy_version | Списывать/release ровно один раз по уникальному reservation ID |
| `signer_accounts` | chain_id,address; next_allocated_nonce; lease_owner; lease_until; fencing_token; paused_reason | UNIQUE(chain_id,address); nonce ledger принадлежит выделенному service account |
| `nonce_families` | id; signer_account_id; account_nonce; batch_id; immutable_tx_digest; resolution; active_attempt_id | UNIQUE(signer_account_id,account_nonce); все replacement относятся к одной family |
| `tx_attempts` | id; family_id; generation; state; raw_transaction; tx_hash; fee fields; fence_at_write; submitted_at; included_block_hash; receipt; actual_cost_wei; revision | UNIQUE(family_id,generation); UNIQUE(tx_hash) WHERE tx_hash IS NOT NULL; `(state,next_reconcile_at)` |
| `tx_send_observations` | attempt_id; rpc_source; started_at; finished_at; outcome; rpc_code; sanitized_message | Append-only; timeout хранится как неизвестный результат |
| `budget_ledger` | entry_id; context_id; kind RESERVE/RELEASE/ACTUAL/ACTUAL_REVERSAL; family/attempt; amount_wei; occurred_at | UNIQUE(idempotency_ref); actual по каждому действительно оплаченному tx |
| `reader_observations` | context_id,event_id; reader identity; observed_revision; finalized occurrence reference; verification status | Кэш с источником; не заменяет собственной tx reconciliation |

Очередь использует технические состояния `QUEUED`, `RESERVED`, `DISPATCHED`, `SETTLED`, `BLOCKED`. Они не заменяют автомат tx attempt. `SETTLED` означает, что не нужно планировать дополнительную публикацию; доказательство применения consumer при этом не возникает. В пределах лимита global/per-producer учитываются QUEUED, RESERVED, DISPATCHED до финального разрешения; BLOCKED также занимает лимит, чтобы конфликтами нельзя было обойти admission control. После SETTLED slot освобождается в той же транзакции. Duplicate не занимает второй slot.

`raw_transaction` вместе с nonce, hash, blob sidecar references/bytes и immutable transaction digest должен пережить restart. Сохранения только txHash недостаточно для безопасного повторного broadcast. Для blob KZG sidecar входит в восстановимый набор; способ wire encoding закрепляется адаптером. Поля receipt никогда не берутся из пользовательского тела запроса.

### 7.4.1. Атомарное принятие события

Предварительная работа вне SQL-транзакции: bounded parsing, размер, domain, signature, разрешенность producer/epoch и вычисление schema verdict. Schema verdict пока не дает early return: authentic competing digest должен попасть в conflict detection даже при неправильном business payload. В транзакции все существенные условия сверяются повторно с фиксированной config revision. Admission не вызывает RPC; ранее импортированное подтверждение finalized predecessor должно иметь проверяемый источник reader.

Порядок блокировок фиксирован: context counter → producer counter → lane → event/position. Все изменяющие пути используют такой же порядок. Это сокращает deadlock; пойманный serialization/deadlock повторяется с ограниченным retry и тем же eventId.

```sql
BEGIN;
SELECT * FROM admission_counters WHERE context_id = $1 FOR UPDATE;
SELECT * FROM producer_counters
 WHERE context_id = $1 AND producer = $2 FOR UPDATE;
SELECT * FROM lane_admission_state WHERE lane_pk = $3 FOR UPDATE;
-- 1. Уже принятый eventId: сверить content, сохранить проверенную новую
--    signature evidence при необходимости; вернуть существующий receipt.
-- 2. Подлинная другая версия позиции: записать evidence и BLOCKED;
--    COMMIT, затем HTTP 409. ROLLBACK здесь потерял бы evidence.
-- 3. Сохранить authentic content/signature/position evidence. Если нет
--    conflict, schema-invalid запись commit-ится как evidence и дает422,
--    без queue slot/acceptedAt. Простой known content еще не duplicate200.
-- 4. Для допустимого event проверить predecessor и непрерывность
--    queue/finalized anchor, limits/tokens, затем создать queue item.
INSERT INTO queue_items (..., accepted_at, deadline_at, policy_version)
VALUES (..., transaction_timestamp(),
        transaction_timestamp() + $service_deadline_interval, $policy_version);
-- 5. Обновить counters и contiguous admission head ровно один раз.
COMMIT;
```

HTTP 202 отправляется только после успешного COMMIT. При потере связи во время commit сервер не выдает выдуманный отрицательный результат: клиент повторяет тот же envelope и получает 200 либо повторное принятие202, если commit отсутствовал. `acceptedAt` первого успешного commit не меняется при retry, policy activation и restart. Пауза intake не запрещает получение статуса и безопасное подтверждение уже принятого duplicate.

### 7.4.2. Резервирование batch

Scheduler читает компактную проекцию eligible lane heads с ограниченными scanned rows; не загружает 100000 payload. После выбора предварительного набора в короткой транзакции берет необходимые rows `FOR UPDATE SKIP LOCKED`, проверяет revisions, допустимые префиксы и отсутствие dispute. Exact ABI bytes строятся для ограниченного набора; при гонке весь план пересчитывается. Не допускается включение только потомка без нужного queued predecessor.

Фиксация `batch + members + queue reservations + credit reservations + budget reservation` атомарна. `attribution_bytes` распределяет фактический размер batch детерминированно; сумма равна byte_length и включает fixed header224 bytes. Это attribution расходов/отчетности, не DRR debit. Для fairness `service_debit_bytes = 544 + pad32(payloadLength)`; DRR резервируется/списывается только для normal-selected records. Urgent EDF учитывается отдельным `urgent_served_bytes` ledger. Алгоритмы и conservation задает [05_SCHEDULER](05_SCHEDULER.md). Пустой tick не кодирует batch: credit/round/cursor могут обновиться отдельным progress-only CAS; WAIT не начисляет credit второй раз. Один event не может иметь две активные queue reservations; это частичный UNIQUE по eventId для reservation status=ACTIVE. После UNKNOWN reservation сохраняется.

### 7.4.3. Lease, fencing и nonce

Все сроки lease вычисляются по времени PostgreSQL. Lease acquisition выполняется compare-and-swap и увеличивает fencing token. Каждый изменяющий запрос worker включает token; обновление нуля строк означает утрату полномочий. Lease не отменяет криптографически действительную транзакцию.

```sql
UPDATE signer_accounts
SET lease_owner = $worker,
    lease_until = clock_timestamp() + interval '15 seconds',
    fencing_token = fencing_token + 1
WHERE id = $account
  AND (lease_until IS NULL OR lease_until < clock_timestamp())
RETURNING fencing_token;

UPDATE tx_attempts SET state = 'SIGNED', raw_transaction = $raw,
  tx_hash = $hash, revision = revision + 1
WHERE id = $attempt AND state = 'PREPARED' AND revision = $revision
  AND EXISTS (
    SELECT 1 FROM signer_accounts a
    WHERE a.id = $account AND a.lease_owner = $worker
      AND a.fencing_token = $fence AND a.lease_until > clock_timestamp()
  );
```

15 seconds в SQL — исходный технический lease worker, настраиваемый отдельно от 30000ms consumer delivery lease. Продление worker lease выполняется до истечения, без увеличения token; новый владелец всегда получает новый token. Signer только подписывает, не отправляет tx. Network sender получает raw bytes только из уже committed `SIGNED`. Если подпись вычислена после потери lease и не была зафиксирована, отправлять ее запрещено.

При старте и перед новым выделением nonce allocator сопоставляет сохраненные families с `latest`/`pending` nonce выделенного аккаунта. RPC pending — наблюдение, не доказательство владения nonce. Если сеть уже потребила nonce, а собственный receipt не найден, signer блокируется с `UNEXPECTED_NONCE_CONSUMED`; необходимо найти tx/receipt либо провести ручное расследование. Запрещено считать batch опубликованным лишь потому, что nonce вырос. Внешнее ручное использование service account запрещается эксплуатационным регламентом.

Replacement сохраняет nonce, chainId, to, value, calldata, access list, gas limit и blob commitments/bytes; изменяются только разрешенные fee fields. Новая generation имеет собственные raw tx/hash. Следить нужно за всеми hashes одной family. Reference R1 допускает одну unresolved nonce family на EOA до canonical mined receipt любого status; после INCLUDED либо нефинального REVERTED разрешен next nonce, если хватает budget. Reorg нижней family приостанавливает новые sends и согласует later nonces. Для нефинального REVERTED event reservations/service credits сохраняются до finalized revert; лишь затем events возвращаются в очередь, а service credit компенсируется. Upper monetary reservation удерживается до finalized receipt любого status; nonfinal actual cost является provisional. После finality сверяется actual, освобождается только unused reserve; стоимость reverted tx остается расходом. Если включилась старая generation, новая перестает считаться кандидатом на самостоятельный эффект; ее запись не удаляется. Переход на calldata для уже подписанного blob attempt выполняется только после однозначного разрешения исходной nonce family и новой оценки необходимости публикации.

## 7.5. Reader: цепочка, получение bytes и проверка

| Таблица | Основные поля | Обязательные ограничения |
|---|---|---|
| `chain_blocks` | chain_id,block_hash,number,parent_hash,timestamp,chain_state,is_canonical,source_id | PK(chain_id,block_hash); UNIQUE(chain_id,number) WHERE is_canonical; genesis исключение parent |
| `scan_cursors` | scanner_id,context_id,last_indexed_number,last_indexed_hash,revision | Продвижение только вместе с persisted logs/jobs |
| `finality_anchors` | chain_id,number,block_hash,source_id,observed_at | Append-only; новый anchor должен продолжать прежний |
| `publications` | id,context_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,advertised fields,receipt_status,blob_versioned_hash,blob_index,ingest_id | UNIQUE(chain_id,block_hash,tx_hash,log_index); identity содержит blockHash |
| `retrieval_jobs` | publication_id,status,attempt_count,next_attempt_at,last_reason,lease/fence | UNIQUE(publication_id); unavailable не означает malformed |
| `content_objects` | content_hash,kind,length,storage_uri,etag,verified_hash,created_at | Hash key; ETag не используется вместо cryptographic hash |
| `publication_contents` | publication_id,batch_hash,structure_status,availability,verifier_version,verified_at | Не объединять availability и structure validity |
| `event_occurrences` | publication_id,record_index,context_id,event_id,signature_id | PK(publication_id,record_index); один event может иметь много occurrences |
| `lane_projections` | lane_pk,contiguous_observed_sequence,contiguous_finalized_sequence,tip_event_id,first_gap,conflict_at,revision | Производная модель; перестраивается из evidence |
| `checkpoint_contents` | context_id,checkpoint_id,lane_pk,last_sequence,last_event_id,issued_at_ms,signature | Digest/подпись по отдельному EIP-712 типу |
| `checkpoint_occurrences` | checkpoint_id,publication/block/tx/log refs,state | Повторные/поздние checkpoints не теряются |
| `checkpoint_evaluations` | checkpoint_id,status,verified_through_sequence,reason,checked_at,revision | OBSERVED/FINALIZED_UNRESOLVED/SATISFIED/CONFLICT/ORPHANED; authorization и chain state отдельно; история сохранена |

Структурный статус batch устанавливается после canonical ABI decode/re-encode и сверки контекста, advertised metadata и limits. `VALID` означает все records VALID; `PARTIALLY_VALID` — структурно корректный batch с хотя бы одним record-level отказом. `STRUCTURE_INVALID` не порождает READY deliveries. До окончания проверки `structure_status` хранится NULL внутри БД как «не оценено»; API представляет это отдельным `verificationPending: true` и не подменяет результат VALID.

Получение blob проверяет связь tx → versioned hash → commitment → доказательство → full blob → frame. `blobIndex=0` относится к tx; если CL API использует индекс blob в блоке, адаптер рассчитывает его по порядку транзакций и проверенным blob hashes, а не подставляет0. Архив может восстановить bytes, но не доверие к blockHash. В R1 поддерживается прямой вызов `tx.to = registry`. Зарегистрированный через внутренний вызов log сохраняется с причиной `UNSUPPORTED_INTERNAL_CALL`, без попытки восстановить аргументы через неоговоренный trace API. Calldata проверяется по input именно той успешной прямой транзакции, receipt и log которой записаны. Ошибки получения сохраняются как UNKNOWN/UNAVAILABLE; bytes, не прошедшие проверку, как CORRUPT с карантинной ссылкой.

### Независимые автоматы

| Сущность | Допустимые переходы | Дополнительное условие |
|---|---|---|
| Event verification | UNVERIFIED→VALID/INVALID; VALID→CONFLICT; INVALID→CONFLICT при подлинном equivocation | INVALID→VALID допустим только повторной проверкой новой корректной signature evidence/исправленной версии verifier с audit, не кнопкой bypass |
| Occurrence | INCLUDED→FINALIZED; INCLUDED→ORPHANED | ORPHANED не превращается в FINALIZED; повторное включение — новая occurrence |
| Availability | UNKNOWN→AVAILABLE/UNAVAILABLE/CORRUPT; UNAVAILABLE→AVAILABLE; CORRUPT→AVAILABLE | Переход к AVAILABLE требует новой проверенной копии bytes |
| Batch | not evaluated→VALID/PARTIALLY_VALID/STRUCTURE_INVALID | Изменение verdict требует новой verifier revision и истории |
| Lane consumer projection | READY→APPLIED; READY/RETRY→BLOCKED_GAP/BLOCKED_CONFLICT; RETRY→DLQ | APPLIED effect не отменяется автоматическим переключением статуса |

Подлинное conflict evidence остается блокирующим независимо от последующей orphaning occurrence: подпись уже доказывает противоречивое заявление producer. Сам факт наблюдения неподписанного мусора в orphaned block такого свойства не имеет. Данные одного event могут иметь ORPHANED occurrence и другую FINALIZED occurrence; применимость определяется существованием подходящей finalized occurrence и всеми остальными условиями.

Reorg-транзакция атомарно помечает измененный suffix INCLUDED-блоков и occurrences как ORPHANED, отменяет производную eligible-доступность, корректирует scan cursor и ставит rebuild jobs. Уже выданных nonfinal consumer deliveries быть не должно. Изменение ранее принятого FINALIZED anchor приводит к HALT; автоматическая перепись applied history запрещена. Log scanner продвигается после долговечной записи logs и retrieval jobs, даже если bytes пока недоступны. Его cursor не равен producer sequence и не является доказательством полноты.

Checkpoint считается SATISFIED только при finalized checkpoint occurrence, разрешенном producer/epoch и восстановленной непрерывной цепочке до указанной пары sequence/eventId: каждое event1..lastSequence должно быть authorized, VALID, AVAILABLE и иметь canonical FINALIZED occurrence. Одних off-chain подписанных bytes недостаточно. До finality состояние OBSERVED; после finality при неполном/неприемлемом prefix — FINALIZED_UNRESOLVED. Если все известные checkpoint occurrences orphaned, состояние ORPHANED. Authentic contradictory evidence имеет приоритет CONFLICT; причина DENIED authorization хранится отдельно и не может давать SATISFIED. Поздний checkpoint меньшей sequence не является конфликтом сам по себе. Совпадающая sequence с другим authentic lastEventId либо несовместимый восстановленный prefix сохраняются как evidence. Пустой checkpoint0/zero допустим, но не доказывает отсутствие дальнейших событий.

## 7.6. Broker deliveries и remote ACK

| Таблица | Поля | Ограничения |
|---|---|---|
| `subscriptions` | id,context_id,name,immutable filters,start_mode,status,created_at,revision | R1 `start_mode=earliest`; фильтры меняются созданием новой subscription |
| `subscription_lane_cursors` | subscription_id,lane_pk,last_acked_sequence,last_acked_event_id,active_delivery_id,blocked_reason,revision | PK(subscription_id,lane_pk); initial0/zero |
| `deliveries` | id,subscription_id,event_id,lane_pk,sequence,state,replay_generation,attempt_in_generation,total_attempts,next_attempt_at | UNIQUE(subscription_id,event_id); одна логическая доставка |
| `delivery_leases` | delivery_id,lease_generation,token_hash,consumer_id,issued_at,expires_at,status | UNIQUE(delivery_id,lease_generation); token random и отдельно от eventId |
| `delivery_failures` | delivery_id,generation,attempt,reason_code,at | Append-only, без business payload/token |
| `ack_receipts` | delivery_id,lease_generation,token_hash,committed_at,local_commit_id | UNIQUE(delivery_id,lease_generation); для идемпотентного повторного ACK |
| `dlq_entries` | delivery_id,replay_generation,opened_at,last_reason,replayed_at,replay_actor | Replay не удаляет историю и не сдвигает sequence |

Одна subscription может иметь **не более одной активной delivery на lane**. Параллельность обеспечивается разными lane. Poll в транзакции выбирает lane heads с `FOR UPDATE SKIP LOCKED`, убеждается в finalized/available/VALID/authorized/contiguous, создает lease30000ms и увеличивает attempt counter. Потерянный HTTP-ответ не отменяет выданную lease. Истечение считается неудачной попыткой; по десятой неудаче создается DLQ и lane блокируется. Replay после устранения причины создает новый replay generation и обнуляет счетчик только этой generation; total_attempts и evidence остаются.

ACK проверяет scoped subscription, delivery, token hash и актуальный generation. В одной транзакции вставляется receipt, delivery становится APPLIED в broker-представлении, а remote cursor продвигается ровно на1 с проверкой previousEventId. Повтор уже принятого ACK с тем же token возвращает прежний receipt200. Старый token без сохраненного ACK получает409; это не основание повторно выполнять бизнес-эффект. NACK/expiration не продвигают cursor. Consumer не может передать произвольный sequence, «skip» или override conflict.

## 7.7. Локальный producer outbox

Producer хранит `producer_lanes`, `business_entities`, `outbox`, `outbox_attempts`. В `producer_lanes` находятся последний зарезервированный sequence/eventId и signer context. В `outbox`: exact unsigned fields/payload/domain/digest, optional signature до завершения signing, context/lane, sequence, createdAtMs, status, retry_at, attempts, publisher receipt, optional direct_tx_family. UNIQUE(eventId) и UNIQUE(lane,sequence) обязательны: этот producer не должен создавать две версии собственной позиции.

Reference flow — SQLite `BEGIN IMMEDIATE`:

1. Проверить бизнес-команду и ее собственный idempotency key.
2. Прочитать текущий lane head; взять next sequence, сформировать payload и exact typed event, вычислить eventId.
3. Insert outbox со статусом PENDING_SIGNATURE и неизменяемым digest/fields/payload.
4. Изменить business entity и lane head; COMMIT.

После commit отдельный signer подписывает сохраненный digest согласно EIP-712 и проверяет recovered address. Conditional update записывает signature и READY_TO_SEND только для той же immutable записи. Crash после вычисления подписи до update допускает новую подпись того же digest: eventId не меняется. Ни HTTP, ни RPC, ни ожидание удаленного signer не удерживают SQLite transaction. Private key не хранится в outbox. Ошибка signer оставляет PENDING_SIGNATURE/attention-required запись и блокирует ее отправку; уже committed business update не объявляется откатившимся. Очередь unsigned outbox ограничена versioned local quota.

Подпись внутри короткой локальной транзакции — допустимая эквивалентная реализация, но reference demo и acceptance используют двухфазный вариант выше. После первого commit запрещено менять bytes/digest/sequence. После READY_TO_SEND retries также сохраняют выбранную signature; обычный transport retry не повторяет signing. Позднейшие события lane не отправляются раньше неподписанного predecessor.

Outbox отправляется по одному непрерывному prefix каждой lane. Следующее событие можно отправить после подтвержденного durable admission предыдущего; если предыдущий ответ потерян, сначала повторяется его eventId. Запись считается завершенной по выбранной политике наблюдаемого finalized результата, а не по HTTP202. Удаление успешных записей в R1 автоматом не выполняется.

## 7.8. Локальный consumer inbox и бизнес-эффект

```sql
CREATE TABLE inbox (
  subscription_id TEXT NOT NULL,
  event_id BLOB NOT NULL CHECK(length(event_id)=32),
  lane_key TEXT NOT NULL,
  sequence TEXT NOT NULL,
  sequence_sort TEXT NOT NULL CHECK(length(sequence_sort)=20),
  previous_event_id BLOB NOT NULL CHECK(length(previous_event_id)=32),
  committed_at TEXT NOT NULL,
  local_commit_id TEXT NOT NULL,
  PRIMARY KEY(subscription_id,event_id),
  UNIQUE(subscription_id,lane_key,sequence)
) STRICT;
CREATE TABLE local_cursors (
  subscription_id TEXT NOT NULL,
  lane_key TEXT NOT NULL,
  last_sequence TEXT NOT NULL,
  last_event_id BLOB NOT NULL CHECK(length(last_event_id)=32),
  revision INTEGER NOT NULL,
  PRIMARY KEY(subscription_id,lane_key)
) STRICT;
```

`lane_key` — canonical JSON массива строк в фиксированном порядке `[chainId,registry,appId,producer,producerEpoch,streamId]`; он не подписывается и не подменяет протокольные hashes. Все binary строки перед включением нормализованы. Уникальная позиция ставится в inbox, где применяется ровно одна версия; competing evidence хранится отдельно, чтобы UNIQUE не терял вторую подпись.

Consumer проверяет envelope, eligibility receipt и свою allowlist. Затем `BEGIN IMMEDIATE`: ищет eventId; при наличии сверяет immutable content и создает только запись намерения ACK. При отсутствии проверяет sequence=local+1 и previousEventId=local eventId, вставляет inbox, выполняет business handler через переданный транзакционный DB handle, обновляет cursor и вставляет `ack_outbox`. Затем COMMIT; после него dispatcher отправляет ACK. Ошибка любого шага делает ROLLBACK. Network ACK не входит в SQLite транзакцию.

Если duplicate eventId уже применен, новый handler не вызывается. Если позиция занята другим eventId, сохраняется local conflict evidence в отдельной транзакции и lane блокируется. Если seq выше ожидаемой, фиксируется BLOCKED_GAP без изменения cursor. Если ниже ожидаемой, но inbox отсутствует, это нарушение локальной целостности; нельзя молча считать такой event duplicate.

Переход committed→ACK может оборваться при crash. После restart ack_outbox повторяет сохраненный ACK; если lease устарела, consumer ожидает redelivery и подтверждает ее новым token без повторного business effect. `local_commit_id` не является доказательством для reader и служит диагностике. Для внешнего HTTP эффекта consumer создает `effect_outbox` в той же транзакции, а downstream обязан поддерживать стабильный idempotency key. Без такой поддержки гарантия ограничена локальной БД.

## 7.9. Control operations и API snapshots

Control хранит следующие security/configuration сущности; secret material не находится в JSON audit/result:

| Таблица | Поля | Правила |
|---|---|---|
| `users` | id,login,display_name,password_hash,password_parameters,role,status,auth_revision,created_at,updated_at | UNIQUE(normalized login); Argon2id; disable вместо удаления; изменение password/role отзывает sessions |
| `principal_grants` | principal_id,app_id,action,producer,producer_epoch,service_class | Нормализованный allowlist; отсутствующий grant не означает allow |
| `api_keys` | key_id,secret_digest,owner_id,label,scopes/grant_ref,created_at,expires_at,revoked_at,last_used_at,revision | Secret256bits; только SHA-256 digest; plaintext возвращается один раз и не сохраняется |
| `sessions` | id,token_digest,user_id,auth_revision,created_at,last_seen_at,idle_expires_at,absolute_expires_at,revoked_at,csrf_digest | Token256bits; idle30min/absolute8h; cookie value отсутствует в audit |
| `benchmark_runs` | id,creator,profile_id,manifest_digest,seed,parameters,status,completeness,created_at,started_at,stopped_at | Parameters immutable после старта; неудачные/censored runs сохраняются |
| `run_artifacts` | id,run_id,kind,storage_ref,sha256,byte_length,media_type,requires_payload_scope,created_at | Immutable content; download через scoped service, не arbitrary URL |

Удаление/понижение последнего активного owner запрещено under serialized authorization lock. Bootstrap owner создается только локальной audited командой. Одноразовая выдача API key — специальный synchronous control результат: after commit plaintext живет только в первом response; lost response не восстанавливается чтением БД. Повтор того же mutation key возвращает metadata предыдущего key и secretUnavailable; безопасное восстановление — revoke и новый issuance. Это явно документируется UI.

Control хранит `operations(id, principal_id, actor_id, action, request_digest, idempotency_key, status, result_ref, failure_code, created_at, updated_at)`, UNIQUE(principal_id,action,idempotency_key). Изменение управляющего состояния и фиксация operation/outbox должны быть атомарны. Переходы operation: PENDING→RUNNING→SUCCEEDED/FAILED; timeout HTTP не меняет статус на FAILED. Worker повторяет эффект по operationId. Аудит содержит actor из проверенного server principal, а не из пользовательского заголовка. Полные контракты — [08_API](08_API.md).

Для списков с изменяемыми status-фильтрами каждый owning service хранит короткоживущие `api_snapshots(id,principal_id,filter_digest,sort,created_at,expires_at,row_count)` и `api_snapshot_rows(snapshot_id,ordinal,entity_key,mutable_projection)`, PK(snapshot_id,ordinal). В короткой REPEATABLE READ transaction фиксируются IDs и изменяемые поля, необходимые для фильтра/ответа; immutable content подставляется по ключу. Это настоящий снимок состава и проекции, без удержания SQL transaction между HTTP-страницами. Исходные bounds: ≤100000 строк на snapshot, ≤4 active snapshots на principal, TTL300s, build timeout3000ms. Слишком широкий фильтр получает явную ошибку, а не незаметно усеченный список. После TTL удаляются только эти технические snapshots. Consumer polling от них не зависит.

## 7.10. Durability, архив и эксплуатация модели

Для PostgreSQL требуются `fsync=on`, `synchronous_commit=on` на путях admission/signing/ACK и штатный WAL. Снятие этих требований в benchmark должно явно менять профиль эксперимента и не подтверждает production acceptance. Process-crash RPO0 не означает защиты от потери диска, ошибочного удаления или отказа единственной машины.

Архивные ключи строятся из versioned prefix/context/content hash; объект сначала пишется во временный key, затем после read-back hash validation создается завершенный manifest. Если хранилище не имеет atomic rename, manifest публикуется последним. Флаг AVAILABLE устанавливается только для проверенной копии. Удаление архива не выполняется обычным retention cron до проверки полного recoverable range и export policy. Raw blob хранится минимум90 days; events/signatures/occurrences/policy history не имеют автоматического TTL в R1.

Миграции отдельно версионируются для `publisher`, `reader`, `control`, двух SQLite-БД и удалённой `bb_cloud` schema; local/cloud DSN и migration roles различаются. Запуск миграций — отдельная команда с advisory lock; все replicas не выполняют DDL при обычном старте. На M0 создается initial schema и golden fixtures. Изменения проходят expand→backfill→verify→switch→contract; destructive contract допускается отдельным релизом после backup/restore rehearsal. Добавление индекса на большую таблицу рассматривает `CREATE INDEX CONCURRENTLY` вне transaction block. Новое enum значение сначала поддерживается reader-кодом, затем writers; предпочтительны TEXT+CHECK при частом развитии state machine.

Миграция unsigned полей обязана проверять верхние границы и round-trip без потери цифр. При несовместимой schema version сервис становится not ready, а не изменяет БД автоматически. Downgrade бинарника допускается только в объявленном compatible window. Для необратимой миграции предусмотрены rollback deployment + restore/PITR, а не фиктивный SQL down, удаляющий evidence. В архив релиза входят migration manifest, checksum каждой миграции, dry-run plan и результаты восстановления из backup в отдельную БД.

## 7.11. Реестр требований

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-DATA-001 | Разделить ownership publisher/reader/control; запретить reader читать publisher SQL | P0 | Проверка grants и успешный reader rebuild без publisher DB |
| REQ-DATA-002 | Сохранять uint64/uint256 без JS Number и без сужения в PostgreSQL/SQLite | P0 | Round-trip 0, 2^53±1, 2^63, 2^64−1, 2^256−1 |
| REQ-DATA-003 | Хранить immutable event contents отдельно от signature evidence | P0 | Два signature одного digest дают один event, две evidence |
| REQ-DATA-004 | Сохранять обе подлинные версии lane/sequence и блокировать lane | P0 | Конкурентный intake/reader ingest конфликтующих records |
| REQ-DATA-005 | Неверная подпись/domain или неразрешенный producer/epoch не должны создавать equivocation | P0 | Invalid signature/domain/epoch negative cases |
| REQ-DATA-006 | Admission commit атомарно фиксирует очередь, acceptedAt, deadline, counters и lane head | P0 | Crash на каждой границе транзакции; duplicate concurrency |
| REQ-DATA-007 | Отказ SEQUENCE_CONFLICT сохраняет evidence даже при HTTP409 | P0 | Проверка committed evidence после ответа409 |
| REQ-DATA-008 | Queue reservations, batch members, fairness credit и budget reserve фиксировать атомарно | P0 | Concurrent schedulers, invariant SQL queries |
| REQ-DATA-009 | Сохранить raw signed tx, nonce, hash и blob sidecar до network send | P0 | Kill-before/after-sign/send fault injection |
| REQ-DATA-010 | Использовать fencing CAS и уникальный nonce ledger; reconcile все hashes family | P0 | Lease takeover и old worker race |
| REQ-DATA-011 | Replacement меняет только fees; UNKNOWN не освобождает reservation | P0 | Timeout/replacement/restart fixtures |
| REQ-DATA-012 | Разделять event verification, chain state, availability и batch status | P0 | Проверка схемы/API и комбинаций state fixtures |
| REQ-DATA-013 | Occurrence identity включает blockHash/txHash/logIndex/recordIndex | P0 | Reorg и повторная публикация одного event |
| REQ-DATA-014 | Scan cursor продвигать вместе с persisted logs/jobs, независимо от availability | P0 | Restart после частичного scan/fetch |
| REQ-DATA-015 | Финальный конфликт chain anchor приводит к HALT | P0 | Finalized ancestry mismatch fixture |
| REQ-DATA-016 | Producer business/outbox/lane head должны commit в одной SQLite transaction | P0 | Process crash и replay business command |
| REQ-DATA-017 | Consumer inbox/business/cursor/ACK intent должны commit атомарно | P0 | Duplicate, crash-before-commit, crash-before-ACK |
| REQ-DATA-018 | На subscription/lane допускается одна active delivery; ACK не позволяет skip | P0 | Concurrent pollers, stale token, out-of-order ACK |
| REQ-DATA-019 | DLQ/replay сохраняют evidence и не продвигают contiguous cursor | P0 | Десять failures, replay, recovery |
| REQ-DATA-020 | Аcknowledged writes должны использовать durable WAL/fsync режим | P0 | Проверка runtime configuration и crash recovery |
| REQ-DATA-021 | Автоматический TTL запрещен для event/signature/occurrence/policy history R1 | P0 | Review retention jobs и destructive migrations |
| REQ-DATA-022 | Архивный AVAILABLE выставлять после проверки hash и manifest; raw blob ≥90 days | P0 | Corrupt archive, incomplete upload, retention test |
| REQ-DATA-023 | Миграции иметь checksum, lock, compatible window, backfill verification и restore plan | P0 | Upgrade fresh/previous fixture, downgrade gate |
| REQ-DATA-024 | Проверять восстановление всех подписанных полей и индексов после backup restore | P1 | Отдельное DR-учение по [14_DEVOPS](14_DEVOPS.md) |

## 7.12. Дополнительные mutable сущности

Полная модель JobDraft и bb_cloud задана [главой24](24_LOCAL_CRUD_AND_CLOUD.md). Это нормативное продолжение модели, не замена таблиц publisher/reader/consumer. В producer SQLite добавить job_drafts, job_identity_reservations, job_command_receipts, job_draft_audit и bounded metadata list snapshots. Publish использует ту же BEGIN IMMEDIATE transaction, что business_entities/outbox/producer_lanes, включая frozen draft state и receipt. Никаких cross-DB commits в этом workflow.

Mutable DRAFT допускает физическое удаление через UI/API; PUBLISHED и исходная immutable history защищены. Для облачных mutable profile/view/note используются отдельные revision/receipts/audit, constraints/RLS и indexes по24.5. Foreign key между local control user и remote profile отсутствует; server auth проверяет local identity, provisioning связывает стабильный UUID. Live cloud lists явно документированы отдельно от snapshot event API; не применять их к научному расчёту на меняющихся страницах.

Каскадное удаление от drafts/views/notes к events/outbox/inbox/occurrences/benchmark runs запрещено. Backup/restore проверяет обе базы отдельно и соответствие identity mapping; наличие облачных notes не закрывает восстановление reader.

Реестр reader `delivery_replays` связывает команду с actor/key, подпиской, доставкой и фактическим поколением DLQ. Nullable `requested_generation` хранит переданное клиентом предусловие. Миграция сохраняет NULL у старых команд. Отдельный unique index запрещает две незавершённые команды для одной доставки. Worker фиксирует результат операции и аудит выдачи нового поколения одной транзакцией.
