# 09. Сервисы, worker interfaces и SDK

Версия: **1.1.0**. Документ определяет ответственность модулей и контракты их реализации. Существование готовой библиотеки или работающего SDK не заявляется. Основание: [архитектура](02_ARCHITECTURE.md), [протокол](03_PROTOCOL.md), [scheduler](05_SCHEDULER.md), [надежность](06_DELIVERY_AND_RECOVERY.md), [данные](07_DATA_MODEL.md), [API](08_API.md). Точный список версий Node.js/TypeScript/viem/c-kzg/Fastify и image digests фиксируется на M0 после проверки совместимости.

## 9.1. Пакеты и dependency rules

| Workspace package | Экспортируемая ответственность | Запрещенные зависимости/поведение |
|---|---|---|
| `@blobbus/protocol` | Types, typed data, hashing, schema bytes digest, laneId, canonical ABI, frame, bounds | DB, HTTP, S3, RPC, системное время, приватные ключи |
| `@blobbus/config` | Strict versioned config/manifest schemas, whitelist mutable settings | Чтение env в pure validator, неявные production defaults |
| `@blobbus/sdk` | Producer/reader clients, local transaction contracts, retries, direct publication orchestration | Импорт `apps/*`, встроенные DB credentials, генерация нового event при retry |
| `@blobbus/db` | Раздельные repositories/migrations для publisher/reader/control | Cross-schema SQL publisher↔reader, business handler consumer |
| `@blobbus/scheduler` | Pure selection/wait/transport cost policies | Реальный RPC, DB, hidden clock, недетерминированные tie-break |
| `@blobbus/chain` | EL/CL adapters, fork capabilities, KZG interface, nonce/tx machinery | Признание archive bytes canonical без chain evidence |
| `@blobbus/archive` | Content-addressed PUT/GET, manifest validation, archive coverage | Изменение существующего объекта другими bytes |
| `@blobbus/observability` | Метрики, redaction, correlation, structured logging | Raw payload/API key/signing key в log labels |
| `@blobbus/testkit` | Golden fixtures, injected faults, fake clock/RNG | Runtime import из production entrypoints |

Сервисы собираются TypeScript strict с exhaustive state handling. Public SDK exports фиксируются через package exports; private repositories не становятся public API случайно. Формат wire DTO генерируется из общих executable schemas. Должны существовать отдельные runtime validation functions: TypeScript type assertion не проверяет недоверенные данные.

## 9.2. Pure protocol interfaces

Следующие сигнатуры задают назначение и единицы. Фактический тип byte buffer может быть Uint8Array; `bigint` разрешен внутри, но не в JSON. Branded strings создаются только проверяющими конструкторами.

```typescript
type Hex = `0x${string}`;
type Bytes32 = Hex & { readonly __brand: "Bytes32" };
type Address = Hex & { readonly __brand: "Address" };
type Signature65 = Hex & { readonly __brand: "Signature65" };
type Uint64String = string & { readonly __brand: "Uint64" };
type Uint256String = string & { readonly __brand: "Uint256" };

interface Domain {
  name: "BlobBus";
  version: "1";
  chainId: bigint;
  verifyingContract: Address;
}
interface EventFields {
  appId: Bytes32;
  streamId: Bytes32;
  producer: Address;
  producerEpoch: bigint;
  sequence: bigint;
  previousEventId: Bytes32;
  schemaId: Bytes32;
  eventType: number;
  createdAtMs: bigint;
  serviceClass: 1 | 2 | 3;
  payloadHash: Bytes32;
}
interface CanonicalEvent {
  domain: Domain;
  fields: EventFields;
  payload: Uint8Array;
  signature: Signature65;
  eventId: Bytes32;
  laneId: Bytes32;
}

function hashPayload(payload: Uint8Array): Bytes32;
function hashEvent(domain: Domain, event: EventFields): Bytes32;
function deriveLaneId(domain: Domain, event: EventFields): Bytes32;
function schemaIdFromExactBytes(schema: Uint8Array): Bytes32;
function verifyEventSignature(event: CanonicalEvent): VerificationResult;
function encodeBatch(context: BatchContext, records: readonly CanonicalEvent[]): Uint8Array;
function decodeCanonicalBatch(bytes: Uint8Array, limits: DecodeLimits): DecodedBatch;
function reencodeDecodedBatch(batch: DecodedBatch): Uint8Array; // raw bounded fields
function packBlob(batchBytes: Uint8Array): Uint8Array;       // exactly131072 bytes
function unpackBlob(blob: Uint8Array): Uint8Array;          // canonical frame only
function encodedBatchSize(payloadLengths: readonly number[]): number;
```

`deriveLaneId` использует полный lane tuple и `abi.encode`, не packed encoding. `hashEvent` использует exact EIP-712 type string из baseline; личная подпись `personal_sign`/EIP-191 здесь недопустима. Prefix domain не включает publisher. `schemaIdFromExactBytes` не делает «похожую» канонизацию JSON: принимает зафиксированный UTF-8 файл с LF, final LF и без BOM; исправление файла создает новый schemaId.

DecodedBatch содержит raw bytes payload/signature, без assertion Signature65/CanonicalEvent до record validation. reencodeDecodedBatch повторно кодирует именно raw decoded ABI fields и не применяет business limits; это позволяет проверить canonical representation даже для record8193/64. Публичный encodeBatch для отправки, напротив, принимает только прошедшие validation CanonicalEvent.

Bounded decode проверяет входной размер до allocations, число records, bounded offsets/lengths, ABI tuple representation, context и `encode(decode(bytes)) === bytes`. Формула при65-byte signature: `224 + Σ(544 + pad32(payloadLength))`. Лимит256 — верхний count, а не обещание вместимости256 записей; packed bytes должны также помещаться126972. Для payload1..32 physical maximum220 records, для пустого payload232, когда схема разрешает пустоту. Cross-language golden vectors должны подтвердить формулу; оптимизация size estimator не заменяет финальный encode-and-check.

`decodeCanonicalBatch` возвращает structural result и список records, после чего независимый verifier проверяет record payload≤8192, signature length65, ECDSA/schema/authorization каждого. Канонический ABI record с payload8193 либо signature64 — individual INVALID, а не whole STRUCTURE_INVALID, если общий batch в пределах и representation canonical. Decoder не выделяет массив по недоверенной длине до общей bounds-проверки. Нельзя считать record валидным только потому, что ABI decode успешен. Для malformed whole structure parser возвращает typed error с safe offset/limit, не частичный применяемый prefix.

## 9.3. Publisher modules

| Модуль | Вход → выход | Устойчивые границы |
|---|---|---|
| `HttpIntake` | validated envelope+principal → AdmissionReceipt/error | Только repository commit дает202 |
| `AdmissionService` | canonical event+config revision → accepted/duplicate/conflict/rejected | Locks/counters/position/queue atomically |
| `PolicyRegistry` | immutable config draft → validated version/active pointer | Не меняет старые deadlines |
| `SchedulerWorker` | compact queue/head/fees/budget → committed batch plan | Credit/reservations вместе с batch |
| `TxCoordinator` | immutable batch plan → nonce family/signed attempt | Signed raw+sidecar durable до send |
| `BroadcastWorker` | committed raw tx → observation | SUBMITTING до сетевого вызова |
| `Reconciler` | persisted hashes/nonces+chain source → state transitions | Timeout остается UNKNOWN |
| `ReaderObservationImporter` | authenticated reader result → finalized prefix anchor | Event/context/signature проверяются, SQL reader не читается |
| `ArchiveAdapter` | verified bytes+evidence → content reference | AVAILABLE после hash/commitment verification |
| `ControlWorker` | durable operation → bounded action/result | operationId как idempotency key эффекта |

Fastify handlers не реализуют очередь через незавершенные promises в памяти. После commit разрешен best-effort wake-up; потеря wake-up компенсируется periodic tick. Intake не держит DB transaction во время RPC, archive PUT или sign service call. При пустом scheduler plan отдельный CAS может сохранить progress credit/round/cursor; empty batch не строится, а WAIT не начисляет credit повторно. Решение WAIT использует индексированный глобальный MIN deadline, а virtual lane heads обновляются после каждого выбранного prefix record. Выбор scheduler bounded: candidates≤1024, scanned rows≤4096, head page≤256; payload читается только для короткого списка кандидатов. Tick не реже1000ms и по admission/head/deadline hints.

```typescript
interface Clock {
  utcNowMs(): bigint;
  monotonicNowMs(): number;
}
interface SchedulerInput {
  nowMs: bigint;
  policy: FrozenPolicy;
  queue: readonly QueueHead[];
  fees: ForkAwareFeeQuote;
  budget: BudgetSnapshot;
  producerDeficits: ReadonlyMap<Address, bigint>;
}
interface BatchPlan {
  planId: string;
  orderedEventIds: readonly Bytes32[];
  expectedRevisions: readonly EntityRevision[];
  transport: "BLOB" | "CALLDATA";
  exactBatchBytes: Uint8Array;
  normalCreditByProducer: ReadonlyMap<Address, bigint>;
  urgentServedBytesByProducer: ReadonlyMap<Address, bigint>;
  reservedWei: bigint;
  reasonCodes: readonly string[];
}
interface SchedulerRepository {
  loadBoundedSnapshot(bounds: CandidateBounds): Promise<SchedulerInput>;
  commitPlan(plan: BatchPlan, fence: bigint): Promise<"COMMITTED" | "STALE">;
}
```

`BatchPlan` не передается producer и не переиспользуется после STALE без повторной оценки. Urgent EDF bytes учитываются отдельно; DRR deficit списывается только за normal-selected bytes, без скрытого неограниченного отрицательного долга. Urgent admission token defaults: producer8192bytes/s burst32768; global16384bytes/s burst126972. Charges применяются только к новому durable class1 event; duplicate не расходует tokens. Размер charge и conservation задает [05_SCHEDULER](05_SCHEDULER.md).

## 9.4. Подпись tx, broadcast и reconciliation

Event signer producer и transaction signer publisher — разные роли. Publisher никогда не получает producer private key. Signer adapter возвращает signature/raw bytes, но не имеет самостоятельного `send` в том же вызове. Tx sender не создает новых unsigned payload. Все units fee — wei, gas limits — integer; snapshot содержит active fork/capabilities и observed head, quote older than2 heads считается stale.

```typescript
interface TransactionSigner {
  readonly address: Address;
  sign(request: FrozenUnsignedTransaction): Promise<SignedTransaction>;
}
interface SignedTransaction {
  rawTransaction: Hex;
  transactionHash: Bytes32;
  sidecar?: PersistableBlobSidecar;
}
interface ChainGateway {
  getAccountNonces(address: Address): Promise<{latest: bigint; pending: bigint}>;
  sendRawTransaction(tx: SignedTransaction): Promise<Bytes32>;
  getTransaction(hash: Bytes32): Promise<TransactionObservation | undefined>;
  getReceipt(hash: Bytes32): Promise<ReceiptObservation | undefined>;
  getFinalizedAnchor(): Promise<BlockAnchor>;
}
```

Перед подписью: проверить active fence, policy budget reserve, estimateGas/caps, chainId, target registry, zero value, exact immutable calldata/blob, разрешенность account nonce. Один publisher EOA в R1 имеет одну nonce family без canonical mined receipt; fee replacements могут давать несколько hashes этой family. После canonical mined receipt любого status (INCLUDED или нефинальный REVERTED) разрешено выделение следующего nonce без ожидания finality, если доступен budget. Если низшая mined family orphaned, новые sends приостанавливаются и выполняется согласование всей последовательности pending nonces.

| Из state | В state | Доказательство/действие |
|---|---|---|
| PREPARED | SIGNED | Raw tx/hash/sidecar и nonce committed |
| PREPARED | CANCELLED | Ни одной durable signature/send; reservations release атомарно |
| SIGNED | SUBMITTING | Committed intent непосредственно до RPC |
| SUBMITTING | SUBMITTED | RPC вернул тот же hash либо доказано known transaction |
| SUBMITTING | UNKNOWN | Timeout/disconnect/неоднозначная ошибка; сохранить наблюдение |
| UNKNOWN | SUBMITTED/INCLUDED/REVERTED | Reconcile нашел tx/receipt с правильным hash/context |
| SUBMITTED | INCLUDED | Успешный receipt, согласованный canonical block |
| SUBMITTED/UNKNOWN | REVERTED | Receipt status0; chain state receipt хранится отдельно |
| INCLUDED | FINALIZED | Receipt block подтвержден finalized ancestry |
| INCLUDED/нефинальный REVERTED | UNKNOWN | Reorg; повторная проверка всех hashes family |
| Предыдущая generation | REPLACED | Другая generation этой family включена; history сохраняется |
| REPLACED | UNKNOWN | Включение replacement orphaned, nonce снова требует reconcile |

Для UNKNOWN выполняются запросы по всем сохраненным hashes и account nonce; отсутствие tx у одного RPC не является доказательством отмены. Допустим rebroadcast **тех же raw bytes**. При fee replacement сохраняются nonce, target, value, calldata, gas limit/access list и blob bytes/commitments; меняются только fee fields. Протокол tx-cancel путем self-transfer отсутствует. Нельзя переключить transport под тем же неразрешенным nonce.

`REVERTED` с нефинальным receipt не означает окончательного разрешения риска reorg: event reservations и service credits сохраняются до finalized revert. Затем events возвращаются в queue и credit компенсируется ровно один раз. Upper monetary reservation сохраняется до finalized receipt обоих outcomes; nonfinal actual — provisional. После finality фактический расход записывается, unused reserve освобождается, gas reverted tx остается оплаченным. На reorg provisional ledger корректируется append-only; прежняя family становится UNKNOWN и после обнаружения pending tx — SUBMITTED. Если account nonce потреблен неизвестной tx, signer HALT до выяснения, event не помечается опубликованным. При финализации расход учитывает actual receipt gas terms, в том числе reverted и duplicate-paid tx. Orphaned tentative expense не считается окончательным paid cost; корректировка ledger append-only и видима в audit.

## 9.5. Reader worker pipeline

Reader стартует с network capability manifest: выбранный canonicality source, EL/CL methods, active fork, KZG backend, support full blob reconstruction и проверенный retrieval route. Универсальная поддержка любого CL endpoint не предполагается. При недоступном required capability reader не обещает проверку blob и сообщает NOT_READY/DEGRADED по характеру отказа.

```typescript
interface PublicationRetriever {
  retrieve(publication: PublicationEvidence, signal: AbortSignal): Promise<
    | {kind: "AVAILABLE"; bytes: Uint8Array; proof: RetrievalProof; sourceId: string}
    | {kind: "UNAVAILABLE"; reason: string; retryAfterMs: number}
    | {kind: "CORRUPT"; reason: string; quarantineRef: string}
  >;
}
interface KzgVerifier {
  verifyFullBlob(input: {
    blob: Uint8Array;
    commitment: Uint8Array;
    proof: Uint8Array;
    expectedVersionedHash: Bytes32;
    forkCapabilities: ForkCapabilities;
  }): Promise<KzgVerification>;
}
interface ReaderVerifier {
  verifyPublication(evidence: PublicationEvidence, bytes: Uint8Array): Promise<VerificationBundle>;
}
```

`HeaderScanner` проверяет block parent continuity и сохраняет registry logs/receipts в bounded ranges. `RetrievalWorker` получает calldata/full blob из объявленного источника или независимого архива. `BatchVerifier` проверяет контекст, canonical ABI/frame, KZG и каждую запись. `LaneProjector` достраивает prefix, gaps, authentic conflict. `FinalityTracker` повышает occurrences по доверенному finalized anchor. `DeliveryWorker` выдает только подходящие lane heads. `CheckpointEvaluator` проверяет signed checkpoint относительно восстановленной цепочки. Все jobs идемпотентны; unique identities заданы [07_DATA_MODEL](07_DATA_MODEL.md).

R1 извлекает данные из прямых вызовов `tx.to=registry`. Internal call log сохраняется как UNSUPPORTED_INTERNAL_CALL; trace API не подключается молча. Малformed batch не должен приводить к unbounded parser memory/CPU; каждый worker имеет ограничение размера job и concurrent tasks. Валидация одного плохого record не блокирует посторонние lane из структурно корректного batch. Подлинный конфликт блокирует всю затронутую lane даже при schema-invalid версии.

Retry retrieval и retry delivery — разные механизмы. Десять consumer attempts не ограничивают восстановление missing blob. Retrieval хранит собственный nextAttemptAt/lastSource/reason, переключается только между разрешенными источниками, сохраняет UNAVAILABLE и допускает operator rescan. Сканирование и archive backfill не переписывают finalized anchor ради исчезнувших данных.

## 9.6. Public producer SDK

SDK разделяет создание подписанного события, передачу publisher и ожидание chain результата. Метод с названием `publish` не должен возвращать boolean, из которого непонятно, что произошло.

```typescript
interface EventSigner {
  readonly producer: Address;
  signEvent(domain: Domain, fields: EventFields): Promise<Signature65>;
  signCheckpoint(domain: Domain, fields: CheckpointFields): Promise<Signature65>;
}
interface PublisherClient {
  submit(event: SignedEventEnvelope, options?: {signal?: AbortSignal}): Promise<AdmissionReceipt>;
  getStatus(eventId: Bytes32, options?: {signal?: AbortSignal}): Promise<PublisherEventStatus>;
}
interface ReaderClient {
  getEvent(eventId: Bytes32, options?: {signal?: AbortSignal}): Promise<EventView>; // metadata
  getEventContent(eventId: Bytes32, options?: {signal?: AbortSignal; signatureHash?: Bytes32}): Promise<RecordContentView>; // payload:read
  getLane(laneId: Bytes32, options?: {signal?: AbortSignal}): Promise<LaneView>;
  waitForFinalized(eventId: Bytes32, options: WaitOptions): Promise<
    | {kind: "FINALIZED"; event: EventView}
    | {kind: "PENDING_TIMEOUT"; lastObserved?: EventView}
    | {kind: "BLOCKED"; reason: string; evidenceRef?: string}
  >;
}
interface ProducerStore {
  withTransaction<T>(fn: (tx: ProducerTransaction) => Promise<T>): Promise<T>;
  claimOutboxHeads(options: ClaimOptions): Promise<OutboxClaim[]>;
  saveAdmission(claim: OutboxClaim, receipt: AdmissionReceipt): Promise<void>;
  scheduleRetry(claim: OutboxClaim, failure: RetryDecision): Promise<void>;
}
```

Producer SDK получает chain/registry/app/manifest из явной immutable конфигурации и сверяет `/v1/protocol`; несовпадение закрывает admission client с DOMAIN_MISMATCH. `createEvent` получает sequence/previousEventId только из producer transaction, а не из непроверенного `maxSequence` publisher. В reference flow unsigned fields/payload/domain, digest/eventId и PENDING_SIGNATURE outbox сохраняются вместе с бизнес-изменением; signer после commit подписывает именно этот digest и переводит запись в READY_TO_SEND. Signature не входит в eventId. До готовности подписи envelope не отправляется. В SDK нет глобального process counter sequence и нет генерации «новой попытки события» с новым timestamp при сетевой ошибке.

Обычный flow:

1. Приложение вызывает транзакционную бизнес-команду; producer store резервирует next position и фиксирует immutable PENDING_SIGNATURE outbox вместе с business state.
2. Signer получает сохраненные fields/digest вне DB transaction, проверяет свою подпись и conditional update-ом ставит READY_TO_SEND. Dispatcher выбирает готовые heads разных lane, сохраняя порядок внутри каждой.
3. `submit` выставляет Idempotency-Key=eventId, валидирует response schema и expected eventId.
4. Receipt202/200 фиксируется локально. При необходимости следующее queued событие lane передается после подтвержденного durable admission predecessor.
5. Независимый observer через reader отслеживает finalized/available/valid status; completion policy outbox не смешивается с admission.

ReaderClient.getEvent возвращает только metadata. getEventContent требует events:read+payload:read и возвращает raw retained content, который может быть INVALID; helper преобразует его в CanonicalEvent только после runtime validation. Consumer poll с deliveries:consume допускается только при scoped payload permission и возвращает полный проверенный envelope. Viewer metadata API не используется как обход запрета payload.

Неверный response eventId/domain — интеграционная ошибка и остановка соответствующего publisher route. SDK не «доверяет» arbitrary HTTP200 body. Оригинальный input payload не логируется при ошибке remote validation. Caller получает typed error с requestId и retry decision.

## 9.7. Retry semantics и direct fallback

Для временных HTTP/network ошибок delay=`max(Retry-After, U(0,min(60000,1000×2^n)))` milliseconds, где n — число последовательных временных неудач от0. При переполнении exponent используется безопасный saturating расчет. Retry-After больше60s соблюдается. Fake RNG/clock доступны тестам; production jitter не синхронизирует все producers. AbortSignal прекращает ожидание/новый send, но не объявляет выполненную mutation отмененной.

| Ситуация | SDK действие | Стабильные данные |
|---|---|---|
| 200 duplicate / 202 accepted | Сохранить receipt, продолжить tracking | eventId/envelope unchanged |
| HTTP timeout/500/503 | Повторить тот же key/body после backoff | Не пересоздавать signature/sequence |
| 429 rate/backlog/urgent quota | Сохранить outbox, соблюдать Retry-After | serviceClass остается подписанным |
| PREDECESSOR_UNKNOWN | Приоритетно повторить/проверить predecessor | Не увеличивать sequence и не skip |
| SEQUENCE_CONFLICT | Block lane, сохранить оба references, operator action | Не подменять payload в старой позиции |
| 400/401/403/413/422 | Stop automatic retry данного item, диагностировать | Outbox не удаляется |
| SendRaw timeout | Reconcile persisted tx hash/nonce; same raw rebroadcast | Не выделять новый nonce вслепую |
| Wait-finality timeout | Вернуть PENDING_TIMEOUT | Не заявлять отсутствие публикации |

Producer outbox не имеет безусловного «удалить после N HTTP retries». Максимум десять относится только к consumer delivery. Operator может исправить credential/configuration и возобновить неизменяемое outbox событие. Изменение schema/body требует новой согласованной бизнес-команды; нельзя переписать уже подписанную sequence.

Автоматический direct fallback включается **явной конфигурацией**, по умолчанию выключен; исходный режим — manual/operator-triggered после диагностики. Она задает разрешенные причины, waiting threshold, signer account, per-tx/total budget и допуск оплаченного duplicate. SDK сначала проверяет publisher status и reader occurrences, если они доступны. Отсутствие ответа publisher не доказывает отсутствие принятия; если policy допускает fallback при неизвестном результате, она прямо допускает возможную вторую оплаченную публикацию того же eventId.

```typescript
interface DirectPublisher {
  prepare(eventOrPrefix: readonly SignedEventEnvelope[], policy: DirectPolicy): Promise<DirectPlan>;
  submitPrepared(planId: string, signal?: AbortSignal): Promise<DirectSubmission>;
  reconcile(familyId: string): Promise<DirectStatus>;
}
```

Direct plan использует **те же подписанные envelopes, registry, appId и codec**. Event не переподписывается на адрес другого агрегатора. В direct batch включается только доступный непрерывный prefix, а не потомок с пропущенным локальным predecessor. Один blob/tx, actual batch size, estimateGas, active fork, max budget и feasibility проверяются до подписания. Calldata может оказаться непригодной из-за gas cap; SDK возвращает typed `TRANSPORT_INFEASIBLE` и не обещает неограниченный fallback.

Direct sender обязан иметь durable nonce/attempt store того же качества, что publisher coordinator. In-memory wallet `.sendTransaction()` без сохранения raw bytes не соответствует R1. Он использует собственный выделенный EOA либо согласованный nonce coordinator; два независимых процесса не используют один tx signer account. Если publisher позже публикует тот же event, reader создает дополнительную occurrence, consumer inbox не создает второй локальный эффект. Duplicate fees сохраняются в измерении, а не скрываются как «бесплатная идемпотентность».

## 9.8. Consumer SDK и транзакционный handler

```typescript
interface ConsumerTransaction {
  readonly business: TransactionBoundBusinessRepository;
  findInbox(eventId: Bytes32): Promise<InboxRecord | undefined>;
  getCursor(laneId: Bytes32): Promise<LocalCursor>;
  insertInbox(event: CanonicalEvent, commitId: string): Promise<void>;
  advanceCursor(expected: LocalCursor, event: CanonicalEvent): Promise<void>;
  enqueueAck(delivery: Delivery, commitId: string): Promise<void>;
  enqueueExternalEffect(effect: IdempotentEffect): Promise<void>;
}
interface ConsumerStore {
  withTransaction<T>(fn: (tx: ConsumerTransaction) => Promise<T>): Promise<T>;
}
type BusinessHandler = (event: CanonicalEvent, tx: ConsumerTransaction) => Promise<void>;

interface ConsumerRunnerOptions {
  subscriptionId: string;
  consumerId: string;
  store: ConsumerStore;
  manifest: FrozenApplicationManifest;
  reader: ReaderClientWithDeliveries;
  handler: BusinessHandler;
  maxParallelLanes: number;
  signal: AbortSignal;
}
```

Перед началом consumer проверяет domain/manifest и локальную schema version. Он выполняет собственную EIP-712/payload/schema проверку полученного event и сравнивает eventId/laneId. Chain canonicality/finality в стандартном client mode доверяется явно выбранному проверяющему reader; клиент, получивший только event и metadata, не должен называться самостоятельным light client Ethereum. Независимость обеспечивается тем, что reader можно развернуть отдельно от publisher и восстановить с нуля.

Для каждого delivery:

1. Проверить response envelope, signature/domain/authorization и что выбранная occurrence имеет FINALIZED+AVAILABLE; при несоответствии не ACK.
2. В локальной транзакции проверить inbox и contiguous cursor. Duplicate eventId выполняет no-op бизнес-части. Иная версия занятой позиции создает conflict evidence, lane блокируется.
3. Для нового подходящего event вставить inbox, вызвать handler **через тот же transaction-bound repository**, обновить cursor и добавить ACK intent. Выполнить COMMIT.
4. Отправить ACK вне transaction; при timeout оставить ACK intent. При stale token дождаться новой lease и подтвердить duplicate новым token.
5. При rollback handler отправить NACK, если lease еще актуальна; иначе естественное expiration приводит к redelivery.

SDK не может гарантировать локальную атомарность, если handler открыл другой connection, выполнил HTTP-вызов или закоммитил собственную транзакцию. Поэтому transaction-bound repository — обязательный контракт adapter, а documentation показывает корректный пример business SQL и отдельный external-effect outbox. Никакая опция `autoAckBeforeHandler` не предоставляется. [Пример SQLite и проверка потери ответа HTTP-приёмника](../apps/demo-consumer/examples/README.md).

В TypeScript SDK `ConsumerRunner.tick()` принимает обработчик через параметры конструктора. В SQLite-адаптере проверка позиции и вставка inbox объединены в `stage` под одним writer lock. Handler получает `tx.business` и `enqueueExternalEffect`; продвижение cursor и создание ACK intent выполняет runner. Зарегистрированные SQL-запросы, запуск и обновление существующей базы описаны в [инструкции consumer](../apps/demo-consumer/README.md#подключение-прикладного-обработчика).

Работа разных lane допускает bounded concurrency, но запись SQLite сериализуется. Проверка/parse выполняются до транзакции, внутри нее нет сетевых операций. `maxParallelLanes` задается явно и не должен превышать capacity local store/lease; SDK ограничивает общее in-flight число и не poll-ит новые deliveries, когда capacity занята. Одна длинная handler operation не должна блокировать event loop так, чтобы терялись все leases.

DLQ является серверным durable состоянием. SDK показывает failure reason/requestId, сохраняет локальные diagnostic references и не переходит к следующей sequence. Replay того же event после исправления handler использует новый lease/generation, но прежний eventId и те же уникальные inbox constraints. Local DB restore старее remote ACK требует восстановления согласованной пары business/inbox/cursor и отдельной subscription/replay-процедуры; молчаливое доверие remote cursor вместо утраченного business state запрещено.

## 9.9. Worker lifecycle, остановка и расширение

Каждый executable использует общий lifecycle: validate config → connect DB → проверить schema/migration version → проверить manifest/capabilities → запустить recovery/reconciliation → READY → начать claims. `start` не мигрирует production schema автоматически. Readiness не выдается до восстановления незавершенных durable attempts.

При SIGTERM: снять readiness, остановить новые HTTP write admissions/claims, завершить короткие локальные транзакции, сохранить/release только неотправленные reservations по допустимому автомату, прекратить новые sends, flush bounded logs/metrics, закрыть connections. Signed/UNKNOWN attempts не cancel-ятся для красивого shutdown. Consumer прекращает poll, дает handler завершить текущую транзакцию в пределах shutdown deadline; незавершенная transaction откатывается, committed ACK intents остаются. Grace period задается config и меньше orchestrator kill timeout.

После restart worker сначала читает свои durable claims. Expired DB leases возвращаются в обработку с новым fencing token. Состояния SUBMITTING после crash переводятся на reconciliation, а не на новый payload. Непрерывность lane/projector можно перестроить; cryptographic evidence и raw signed transactions нельзя «перегенерировать примерно».

Расширение transport, multi-network, online rotation, BAM adapter, light-client proofs и поддержка internal registry calls требуют отдельного ADR и fixture suite. Они не добавляются скрытой настройкой, которая меняет digest либо semantics текущего BB-1. Новый handler schema регистрируется новым schemaId и manifest revision в предусмотренном релизном процессе.

## 9.10. BFF/control client interfaces

Dashboard BFF держит sessions на сервере, выполняет Origin/CSRF и передает проверенный principal в authorization service. Browser bundle не импортирует producer signer, transaction signer, DB repositories или service API key. UI использует generated metadata/content types из [08_API](08_API.md); отдельное чтение payload требует явного scoped запроса.

```typescript
interface ControlClient {
  getOperation(id: string): Promise<ControlOperation>;
  listPolicyVersions(query: PolicyQuery): Promise<Page<PolicyView>>;
  getCurrentPolicy(appId: Bytes32): Promise<PolicyView>;
  getPolicy(version: number): Promise<PolicyView>;
  patchDraft(version: number, request: DraftPatch, key: string): Promise<ControlOperation>;
  flushScheduler(request: FlushRequest, key: string): Promise<ControlOperation>;
  listBenchmarkRuns(query: RunQuery): Promise<Page<BenchmarkRunView>>;
  getBenchmarkRun(id: string): Promise<BenchmarkRunView>;
  listArtifacts(runId: string): Promise<readonly ArtifactView[]>;
  downloadArtifact(runId: string, artifactId: string): Promise<ReadableStream<Uint8Array>>;
}
```

Generated owner client отдельно предоставляет users/API-key management; одноразовый key response не помещается в общий retry-result cache, telemetry, persistent browser storage или operation result. При lost response клиент показывает metadata и действие revoke/reissue, не обещает восстановление секрета. BFF session refresh не расширяет role/scopes и не подменяет identity пользователя service owner key.

Draft editor отправляет expectedRevision и стабильный mutation UUID. После validate version immutable; дальнейшая правка требует нового draft. `flushScheduler` означает один немедленный безопасный dispatch decision для текущей очереди, без принудительного отбора invalid/conflicting events, изменения signed class, превышения бюджета или обхода nonce uncertainty. Run client различает lifecycle, completeness и operation outcome: завершенный HTTP запрос Start/Stop не доказывает полноту измерений или финальность tx. Artifact downloader проверяет metadata hash/size, ограничивает media types и не следует неразрешенным redirects.

## 9.11. Реестр требований и критерии готовности SDK

SDK считается готовым при наличии API reference, generated types, runnable producer/consumer examples, SQLite adapters, documented transaction contract, error/retry matrix и проверки полного демонстрационного пути из [16_ACCEPTANCE](16_ACCEPTANCE.md). Пример должен реально осуществлять durable outbox/inbox, а не заменять их массивом в памяти. Исходники и exact package versions входят в будущий release manifest.

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-SDK-001 | Один pure protocol package должен задавать hash/codec/frame/laneId для всех сервисов | P0 | Dependency graph и shared golden vectors |
| REQ-SDK-002 | Схема SDK и runtime HTTP validation должны генерироваться из общего контракта | P0 | Drift check, unknown-field/uint64 fixtures |
| REQ-SDK-003 | Подпись Event должна использовать exact EIP-712 domain/type, не personal_sign | P0 | Wrong-domain/wrong-signing-method negative vectors |
| REQ-SDK-004 | Decode должен быть bounded и canonical re-encode проверяемым | P0 | Malformed offset/length/trailing data fuzz |
| REQ-SDK-005 | Scheduler worker должен соблюдать candidates1024/scanned4096/headpage256 | P1 | Instrumented100000-row tick run |
| REQ-SDK-006 | Urgent ledger и normal DRR credit должны быть раздельными | P0 | Reservation/conservation/rollback fixtures |
| REQ-SDK-007 | Signer должен быть отделен от sender; sender читает только persisted raw tx | P0 | Dependency/API review, crash fault test |
| REQ-SDK-008 | На EOA допускается одна unresolved nonce family до canonical mined receipt; replacements сохраняют payload | P0 | Concurrent sender/replacement/reorg test |
| REQ-SDK-009 | Reconciler должен проверять все hashes и не считать timeout отсутствием публикации | P0 | RPC timeout, old hash included, nonce consumed unknown |
| REQ-SDK-010 | Reader modules должны восстанавливаться без publisher DB и проверять evidence независимо | P0 | Fresh reader recovery с network DB isolation |
| REQ-SDK-011 | Producer SDK должен сохранять business/outbox/sequence атомарно | P0 | Demo process crash на границах commit |
| REQ-SDK-012 | Retry не должен изменять подписанный envelope/eventId | P0 | Captured HTTP bodies при500/429/timeout |
| REQ-SDK-013 | HTTP temporary retries должны иметь full jitter1s..60s и учитывать Retry-After | P0 | Deterministic clock/RNG tests |
| REQ-SDK-014 | Direct fallback должен быть явным, budgeted и использовать тот же envelope/domain/registry | P0 | Dual-publication single local effect fixture |
| REQ-SDK-015 | Direct send должен иметь durable nonce/attempt store и feasibility checks | P0 | Restart после sign/send и gas-cap failure |
| REQ-SDK-016 | Consumer SDK должен иметь transaction-bound handler и ACK только после commit | P0 | External transaction misuse example + integration crashes |
| REQ-SDK-017 | Consumer local inbox должен делать duplicate no-op без cursor skip | P0 | Lost ACK, redelivery, conflicting position |
| REQ-SDK-018 | Consumer не должен заявлять independent finality verification по одному EventView | P0 | API/docs review trust boundary |
| REQ-SDK-019 | Worker startup/shutdown должен сохранять неизвестные отправки и committed ACK intents | P0 | SIGTERM/SIGKILL restart matrix |
| REQ-SDK-020 | Release SDK должен включать runnable SQLite producer/consumer examples и pinned dependencies | P0 | Clean-install end-to-end demo |
| REQ-SDK-021 | Retrieval retry и consumer DLQ attempts должны быть независимыми | P0 | >10 unavailable fetches без потери восстановимости |
| REQ-SDK-022 | Wait-for-finality timeout должен возвращать PENDING, не false publication failure | P0 | Delayed finality и eventual successful result |

## 9.12. Прикладные модули полного R1

Demo-producer дополнить `JobDraftRepository`, `JobIdentityRepository`, `JobCommandService` и private Fastify routes. Все методы publish принимают явную SQLite transaction; repository не делает неявный independent commit. `createDraft/updateDraft/deleteDraft/publishDraft/getCommand` имеют контракты главы24. Typed client не сериализует исходный payload повторно после publish. Signing/network wake-up только после commit; periodic outbox worker закрывает потерю wake-up.

Dashboard/BFF дополнить `JobDraftClient`, `CloudWorkspaceRepository`, `CloudProvisioningService`, `CloudOperationRepository`. `withCloudActorTransaction(actor, callback)` получает одно connection, begin/context/SQL/commit либо rollback и release в finally; callbacks не запускают local SQL/RPC side effect. Runtime role не выдаётся браузеру. Repository API требует workspace/actor/app scope, не принимает arbitrary SQL/table/URL.

Cloud connection pool/timeouts, typed filters, revision/idempotency, degraded health, actor context isolation и remote migration tool являются частью R1. Cloud adapters не импортируются из pure protocol или scheduler. Auth accounts остаются local; provider Auth не вводится без ADR. Member provisioning сохраняет отдельные локальный и удалённый outcomes, safe retry без обещания distributed ACID.
