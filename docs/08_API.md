# 08. HTTP API, DTO, ошибки и административные операции

Версия: **1.1.0**. Это контракт будущей реализации. Он дополняет [baseline](../SPEC_BASELINE.md), [протокол](03_PROTOCOL.md), [модель данных](07_DATA_MODEL.md), [SDK](09_SERVICES_AND_SDK.md), [security](10_SECURITY.md) и [UI](11_UI.md). Указанные пути относительны к настроенным `publisherBaseUrl` и `readerBaseUrl`; никакой адрес развернутого сервиса в ТЗ не заявляется.

## 8.1. Общие правила транспорта

Префикс business API — `/v1`. В production применяется HTTPS. Формат JSON — UTF-8, `Content-Type: application/json`; response также JSON, кроме SSE/метрик/экспорта. Максимум request body131072 bytes проверяется на ingress и Fastify до JSON parsing. `Content-Encoding` для write JSON в R1 не принимается, чтобы сжатие не обходило предел. Duplicate JSON keys, trailing JSON, non-finite numbers и некорректный UTF-8 дают400. Сервер не исправляет поврежденное тело автоматически.

Все uint64/uint256, включая chainId, sequence, epoch и createdAtMs, передаются десятичными строками без ведущих нулей. JSON integer используется только для документированных ограниченных величин. `0x` bytes имеют четную длину и lowercase; addresses нормализуются в lowercase SDK. Write API требует уже канонического представления: uppercase hex, `+1`, `01`, `1e3` отклоняются400. Подпись проверяется отдельно от синтаксиса. Обязательные поля нельзя заменить null; неизвестные write-поля запрещены. Неизвестные read-поля клиент обязан игнорировать для совместимого расширения v1.

Каждый ответ содержит `X-Request-Id`; сервер принимает корректный ограниченный входной request ID либо генерирует новый. Значение не считается authority. Лимит входного ID128 ASCII bytes, запрещены управляющие символы. Business payload/token/raw tx не включаются в error details и request logs. Секретные ответы, event payload и token-bearing delivery ответы имеют `Cache-Control: no-store`. ETag для versioned config допускается при auth-aware private caching.

На write API `Authorization: Bearer <api-key>` обязателен. API key имеет разрешенные appId, producer/epoch и actions. Signature не заменяется наличием API key. На read API требуется scoped principal; public read включается только явной отдельной конфигурацией с ограничением видимых app/полей. Ошибка существования чужого объекта возвращает404, если раскрытие existence запрещено security policy.

## 8.2. Типы и точный event envelope

Ниже фрагмент OpenAPI3.1/JSON Schema, подлежащий переносу в реализацию и проверке contract tests. Значения `x-*` — обязательные семантические проверки, которые JSON regex один не выражает. SQL/SDK не должны генерировать отличающуюся схему вручную.

```yaml
openapi: 3.1.0
components:
  schemas:
    Uint64:
      type: string
      pattern: '^(0|[1-9][0-9]*)$'
      maxLength: 20
      x-bigint-maximum: '18446744073709551615'
    Uint256:
      type: string
      pattern: '^(0|[1-9][0-9]*)$'
      maxLength: 78
      x-bigint-maximum: '115792089237316195423570985008687907853269984665640564039457584007913129639935'
    Bytes32:
      type: string
      pattern: '^0x[0-9a-f]{64}$'
    Address:
      type: string
      pattern: '^0x[0-9a-f]{40}$'
    Signature65:
      type: string
      pattern: '^0x[0-9a-f]{130}$'
      x-ecdsa: 'r||s||v; low-s; v=27 or 28; recovered address=producer'
    Payload:
      type: string
      pattern: '^0x([0-9a-f]{2})*$'
      maxLength: 16386
    PublishEventRequest:
      type: object
      additionalProperties: false
      required:
        - protocolVersion
        - chainId
        - registry
        - appId
        - streamId
        - producer
        - producerEpoch
        - sequence
        - previousEventId
        - schemaId
        - eventType
        - createdAtMs
        - serviceClass
        - payload
        - signature
      properties:
        protocolVersion: {type: integer, const: 1}
        chainId: {$ref: '#/components/schemas/Uint256'}
        registry: {$ref: '#/components/schemas/Address'}
        appId: {$ref: '#/components/schemas/Bytes32'}
        streamId: {$ref: '#/components/schemas/Bytes32'}
        producer: {$ref: '#/components/schemas/Address'}
        producerEpoch: {$ref: '#/components/schemas/Uint64'}
        sequence: {$ref: '#/components/schemas/Uint64'}
        previousEventId: {$ref: '#/components/schemas/Bytes32'}
        schemaId: {$ref: '#/components/schemas/Bytes32'}
        eventType: {type: integer, minimum: 0, maximum: 4294967295}
        createdAtMs: {$ref: '#/components/schemas/Uint64'}
        serviceClass: {type: integer, enum: [1, 2, 3]}
        payload: {$ref: '#/components/schemas/Payload'}
        signature: {$ref: '#/components/schemas/Signature65'}
        expectedEventId: {$ref: '#/components/schemas/Bytes32'}
      x-checks:
        - 'chainId and registry equal configured BB-1 domain'
        - 'appId, streamId and producer are nonzero; stream/producer/epoch allowed by manifest'
        - 'sequence >= 1; sequence=1 requires previousEventId=bytes32(0)'
        - 'sequence>1 requires nonzero previousEventId'
        - 'payloadHash=keccak256(decoded payload bytes), computed by server'
        - 'eventId=EIP-712 Event digest, not JSON hash'
        - 'expectedEventId, when present, equals computed eventId'
        - 'payload satisfies exact schemaId selected by application manifest'
```

`payloadHash` и `eventId` не принимаются как доверенные поля envelope: первый вычисляется, второй может быть передан лишь как `expectedEventId`. Signature включает payloadHash посредством точного типа Event. Сериализация JSON не подписывается. `expectedEventId` в ответном envelope не возвращается. `serviceClass` отражает подписанное намерение producer, но admission дополнительно проверяет право класса и quotas.

Переносимый `LaneKey` имеет шесть полей: `chainId`, `registry`, `appId`, `producer`, `producerEpoch`, `streamId` с типами выше. `laneId` — bytes32 по формуле [03_PROTOCOL](03_PROTOCOL.md). Внутренние PostgreSQL UUID lane не выходят в API.

## 8.3. Каталог endpoint

Названия scopes ниже — нормативные semantic actions; формат хранения ключа определяется security-модулем. Проверки app/producer накладываются дополнительно к scope. Роль viewer никогда не получает write через наличие UI-кнопки; benchmark_runner не получает управление production policy.

| Сервис | Method и path | Scope / роль | Успех |
|---|---|---|---|
| Publisher | `POST /v1/events` | `events:publish`, разрешенный producer | 202 new; 200 duplicate |
| Publisher | `GET /v1/events/{eventId}` | `events:read` | 200 admission/queue/attempt metadata |
| Publisher/Reader | `GET /v1/events/{eventId}/content` | `events:read` + `payload:read` | 200 retained record content |
| Publisher | `GET /v1/events` | `events:read` | 200 snapshot page |
| Publisher | `GET /v1/batches/{batchId}` | `operations:read`, viewer+ | 200 metadata/members |
| Publisher | `GET /v1/attempts/{attemptId}` | `operations:read`, viewer+ | 200 safe tx status |
| Publisher | `POST /v1/checkpoints` | `checkpoints:publish`, разрешенный producer | 202 new relay job; 200 duplicate |
| Publisher/Reader | `GET /v1/protocol` | `config:read` либо явный public read | 200 public protocol/config metadata |
| Reader | `GET /v1/events/{eventId}` | `events:read` | 200 EventView |
| Reader | `GET /v1/events` | `events:read` | 200 snapshot page |
| Publisher/Reader | `GET /v1/events/{eventId}/signatures` | `events:read` | 200 signature metadata page, без signature bytes |
| Reader | `GET /v1/events/{eventId}/occurrences` | `events:read` | 200 snapshot page |
| Reader | `GET /v1/lanes/{laneId}` | `events:read` | 200 gap/conflict/verified heads |
| Reader | `GET /v1/lanes` | `events:read` | 200 snapshot page |
| Reader | `GET /v1/checkpoints/{checkpointId}` | `events:read` | 200 checkpoint evidence/status |
| Reader | `GET /v1/publications/{publicationId}` | `events:read` | 200 metadata, availability, verification |
| Reader | `POST /v1/subscriptions` | `subscriptions:manage`, operator/owner | 201 |
| Reader | `GET /v1/subscriptions/{subscriptionId}` | scoped `deliveries:read` | 200 cursors/blocked counters |
| Reader | `POST /v1/subscriptions/{subscriptionId}/deliveries/poll` | scoped `deliveries:consume` | 200, в том числе пустой массив |
| Reader | `POST /v1/subscriptions/{subscriptionId}/deliveries/{deliveryId}/ack` | scoped `deliveries:consume` | 200 receipt |
| Reader | `POST /v1/subscriptions/{subscriptionId}/deliveries/{deliveryId}/nack` | scoped `deliveries:consume` | 200 RETRY/DLQ status |
| Reader | `GET /v1/subscriptions/{subscriptionId}/dlq` | `deliveries:read`, operator/viewer | 200 snapshot page |
| Publisher/Reader | `GET /v1/notifications` | scoped `events:read` | 200 SSE stream |
| Owning service | `GET /v1/control/operations/{operationId}` | operation owner или `operations:read` | 200 durable operation |

`GET /v1/protocol` возвращает protocolVersion, chainId, registry, configured app manifests/digests в scope, codecVersion, limits, policyVersion, supportedTransport, supportedPublicationShape=`DIRECT_REGISTRY_CALL`, finalityTrust mode и serviceVersion. Он не раскрывает RPC credentials, private network endpoints, API key material или signer secrets.

Все event list/detail responses всегда metadata-only: наличие payload:read не меняет их shape. `GET /v1/events/{eventId}/content` — отдельное явное действие для чтения payload и signature; требует одновременно events:read и payload:read в том же app/producer scope, иначе403. Raw signature/conflict evidence bytes доступны только через этот scope; metadata показывает IDs/counts. Permission deliveries:consume допускается только вместе с правом payload для данной subscription, поскольку poll возвращает full envelope.

`GET /v1/attempts/{id}` показывает account address, nonce string, hashes generations, transport, receipt metadata, reserve/actual fee, reason codes и reconciliation state. Raw signed tx, raw blob и access credentials обычному viewer не возвращаются. Event payload доступен только с payload:read в разрешенном app scope; UI не должен автоматически раскрывать все payload при открытии overview.

## 8.4. Прием события: идемпотентность и ответы

`POST /v1/events` принимает ровно один `PublishEventRequest`. Batch intake и автоматическое расщепление одного payload не входят в R1. Опциональный `Idempotency-Key` должен быть lowercase bytes32 и **равняться computed eventId**. Заголовок с произвольным UUID здесь недопустим.

Сначала проверяются transport/body/auth/domain/подпись и разрешенность producer/epoch; schema verdict вычисляется, но не завершает проверку authentic conflict. Затем в durable транзакции проверяются duplicate и authentic competing versions; schema-invalid подлинная версия также сохраняется как evidence. При отсутствии конфликта проверяются schema verdict, predecessor и quotas. Сохраненная evidence без admission receipt не считается accepted duplicate200. Уже принятый правильный duplicate возвращается200 и не получает новую квоту, новый deadline или второе место в queue. Иная валидная signature одного digest также duplicate. Нельзя обойти проверку signature, отправив известный eventId в `expectedEventId`.

```typescript
type AdmissionReceipt = {
  eventId: Bytes32;
  laneId: Bytes32;
  sequence: Uint64String;
  result: "ACCEPTED" | "DUPLICATE";
  acceptedAt: Rfc3339Utc;
  deadlineAt: Rfc3339Utc;
  policyVersion: number;
  admissionState: "QUEUED" | "RESERVED" | "DISPATCHED" | "SETTLED" | "BLOCKED";
  statusUrl: string;                 // relative GET /v1/events/{eventId}
  requestId: string;
};
```

202 означает commit, но не dispatch/inclusion/finality/application. `Location` содержит statusUrl. 200 duplicate содержит исходные acceptedAt/deadline и текущий status. Если после принятия выявлен конфликт, status содержит BLOCKED и conflict reference; это не «новое принятие». Для впервые полученного competing event сервер commit-ит evidence, блокирует lane и отвечает409 `SEQUENCE_CONFLICT`, не202.

Если подлинный predecessor уже известен, но signed previousEventId successor ему противоречит, ответ409 SEQUENCE_CONFLICT содержит safe details.kind=PREDECESSOR_MISMATCH и reference сохраненной evidence. Если предшественник неизвестен, остается PREDECESSOR_UNKNOWN.

Predecessor допускается из непрерывной durable queue этого publisher либо из его проверенного reader observation о finalized валидном prefix. Сервер не делает синхронный RPC в admission critical path. Пока импорт такого observation не завершен, ответ409 `PREDECESSOR_UNKNOWN` корректен: producer сохраняет outbox и сначала восстанавливает предшественника. Gap не заполняется выдуманным пустым событием.

После deadline очередь не удаляет событие и не изменяет createdAtMs: оно остается кандидатом с просроченным SLO. API возвращает diagnostic `deadlineExceeded` в статусе, но не обещает принудительную публикацию при отсутствии RPC/budget. Transport выбирается policy; клиент не добавляет неподписанное `urgent=true` или произвольную замену serviceClass.

## 8.5. Read DTO и доказательства статуса

```typescript
type EventVerification = "UNVERIFIED" | "VALID" | "INVALID" | "CONFLICT";
type ChainState = "INCLUDED" | "FINALIZED" | "ORPHANED";
type Availability = "UNKNOWN" | "AVAILABLE" | "UNAVAILABLE" | "CORRUPT";

type EventView = {
  eventId: Bytes32;
  laneId: Bytes32;
  metadata: EventMetadata;         // signed fields/domain; no payload/signature
  payloadHash: Bytes32;
  verification: EventVerification;
  validationRevision: Uint64String;
  verifierVersion: string;
  manifestVersion: number;
  reasonCodes: string[];
  occurrences: OccurrenceView[];   // inline limit20, separate collection for rest
  occurrencesTruncated: boolean;
  contentAvailable: boolean;
  signatureEvidence: {signatureHash: Bytes32; cryptoResult: "UNVERIFIED" | "VALID" | "INVALID"}[]; // inline max20
  signatureEvidenceCount: Uint64String;
  signatureEvidenceTruncated: boolean;
  contentUrl?: string;              // present only when payload scope permits
  readyForDelivery: boolean;
  blockingReasons: string[];
  firstSeenAt: Rfc3339Utc;
  updatedAt: Rfc3339Utc;
  conflictId?: string;
  acceptedAt?: Rfc3339Utc;         // only publisher has authoritative admission
  deadlineAt?: Rfc3339Utc;
  policyVersion?: number;
};
type EventMetadata = {
  protocolVersion: 1;
  chainId: Uint256String;
  registry: Address;
  appId: Bytes32;
  streamId: Bytes32;
  producer: Address;
  producerEpoch: Uint64String;
  sequence: Uint64String;
  previousEventId: Bytes32;
  schemaId: Bytes32;
  eventType: number;                // uint32
  createdAtMs: Uint64String;
  serviceClass: number;             // uint8; unsupported value remains INVALID evidence
};
type RecordContentView = {
  eventId: Bytes32;
  laneId: Bytes32;
  metadata: EventMetadata;
  payload: HexBytes;                // exact retained bytes, bounded by source batch
  signature: HexBytes;              // selected evidence; may have invalid length
  payloadHash: Bytes32;
  signatureHash: Bytes32;
  verification: EventVerification;
  validationRevision: Uint64String;
};
type OccurrenceView = {
  publicationId: string;
  recordIndex: number;
  transport: "BLOB" | "CALLDATA";
  transactionHash: Bytes32;
  blockHash: Bytes32;
  blockNumber: Uint64String;
  logIndex: number;
  chainState: ChainState;
  availability: Availability;
  publisher: Address;
  observedAt: Rfc3339Utc;
  finalizedAt?: Rfc3339Utc;
  finalityAnchor?: {blockHash: Bytes32; blockNumber: Uint64String; sourceId: string};
};
```

В EventView отсутствуют payload/signature. Content endpoint возвращает RecordContentView из сохраненной evidence; optional `signatureHash` query выбирает конкретную signature данного event, иначе возвращается выбранная evidence. Metadata detail предоставляет signature evidence IDs/counts, не скрывая конфликт; полная metadata pagination доступна через /v1/events/{eventId}/signatures без raw bytes. Read content DTO намеренно допускает raw payload/signature, которые не прошли record limits: canonical ABI с payload8193 или signature64 сохраняется как INVALID. Это не SignedEventEnvelope, готовый к publish; SDK обязан выполнить protocol validation перед преобразованием. Для любого возвращенного bytes-поля hard bound126972, а весь исходный batch уже bounded. Доступ к content не изменяет verification. Event со статусом INVALID доступен для диагностики в разрешенном scope, но не становится eligible. `readyForDelivery` — текущая derived оценка reader, а не обещание навечно: позднее authentic equivocation блокирует lane. Для subscription дополнительно учитываются ее cursor, lease и DLQ. Отсутствующий optional field не заменяется пустой строкой или фиктивным timestamp.

Batch/publication detail возвращает раздельно `availability`, `verificationPending`, `batchStatus` и per-record results. При `verificationPending=true` поле batchStatus отсутствует; после оценки оно одно из STRUCTURE_INVALID/VALID/PARTIALLY_VALID. Record-level errors не маскируются общим VALID. `UNSUPPORTED_INTERNAL_CALL` явно отображается как неподдержанный маршрут извлечения, не как cryptographic acceptance.

`GET /v1/lanes/{laneId}` возвращает LaneKey, observed/finalized contiguous heads, firstGap при наличии, conflict evidence references, latest SATISFIED checkpoint и отдельные subscription cursor references. «Максимальная замеченная sequence» не называется непрерывной позицией. Пропавший хвост без checkpoint не определяется как доказанная потеря.

## 8.6. Pagination, фильтры и snapshots

Списки используют `limit` default100/max500 и opaque `cursor`. Offset pagination не предоставляется. Первый запрос фиксирует snapshot состава и изменяемых полей; порядок по умолчанию `firstSeenAt ASC, ingestId ASC` либо документированный ordinal конкретной коллекции. Для событий одной lane допускается `sequence ASC,eventId ASC`, чтобы обе conflict versions имели определенный порядок. Snapshot DTO:

```typescript
type Page<T> = {
  items: T[];
  snapshot: {id: string; createdAt: Rfc3339Utc; expiresAt: Rfc3339Utc};
  nextCursor?: string;
  hasMore: boolean;
  totalMatched: Uint64String;
  requestId: string;
};
```

Основные filters: appId обязательно; producer, producerEpoch, streamId/laneId, eventId, sequenceFrom/To, serviceClass, schemaId, policyVersion, attemptId, txHash, transport, blockFrom/To, verification, occurrence chainState, availability и subscription consumerState применяются только к коллекциям, где соответствующие данные существуют. Несовместимый filter возвращает400 `UNSUPPORTED_FILTER`; он не игнорируется. Диапазон дат требует `timeField=createdAt|acceptedAt|firstSeenAt|includedAt|finalizedAt`; default firstSeenAt. Reader не поддерживает acceptedAt/policyVersion publisher как собственные authoritative filters. BFF объединяет результаты только с явным указанием источника.

Cursor подписывается MAC и связывает principal/scope, canonical filters, sort, snapshot ID, page size и последнюю позицию. Последующие страницы используют cursor; повторные filters разрешены только при точном совпадении. Изменение limit/filter/sort дает409 `CURSOR_CONTEXT_MISMATCH`. Истечение snapshot дает410 `CURSOR_EXPIRED`, клиент начинает новый список. Несуществующий/поврежденный cursor дает400. Текущий detail после нажатия строки может показывать более свежий статус, чем snapshot; API/UI показывают snapshot.createdAt.

Ограничения snapshot:100000 rows, TTL300s, максимум4 активных на principal, build timeout3000ms. Превышение rows дает422 `FILTER_TOO_BROAD` с предложением сузить range без раскрытия чужих данных; quota —429; build timeout —503. История не обрезается молча. Пагинация не является durable delivery; consumer не строится на list endpoint.

## 8.7. Subscription, poll, ACK, NACK, DLQ

Создание subscription принимает `name`1..120 Unicode characters, `appId`, optional arrays `streamIds`, `producers`, `producerEpochs` и `start: {mode:"earliest"}`. Arrays bounded≤100 each, duplicates запрещены, все значения нормализованы. Фильтры пересекаются; пустой массив недопустим, отсутствие означает все разрешенные значения данного измерения. Контекст chain/registry берется из настроенного reader и возвращается в результате. Изменение фильтра либо start после создания запрещено; создается новая subscription. Произвольный skip/import cursor в R1 отсутствует.

Для poll/ACK/NACK scoped deliveries:consume проверяется вместе с payload permission данной subscription; metadata-only viewer не может получить full envelope через consumer API. Poll body: `{consumerId: UUID, limit?: integer1..500, waitMs?: integer0..25000}`. Defaults limit100/waitMs0. Response всегда200 `{deliveries: Delivery[], serverTime, requestId}`; отсутствие доступных событий — `[]`, не ошибка. HTTP timeout клиента должен превышать waitMs плюс transport margin. Lease начинается в момент durable claim перед ответом, а не в начале long poll. Одна lane получает не более одного active delivery в subscription; разные consumers конкурируют через DB locks/fencing.

```typescript
type Delivery = {
  deliveryId: string;
  subscriptionId: string;
  eventId: Bytes32;
  laneId: Bytes32;
  event: SignedEventEnvelope;
  payloadHash: Bytes32;
  replayGeneration: number;
  attemptNumber: number;             // 1..10 within generation
  leaseToken: string;                // random opaque token, >=256 bits entropy
  leaseExpiresAt: Rfc3339Utc;
  eligibility: {
    verifiedAt: Rfc3339Utc;
    validationRevision: Uint64String;
    manifestVersion: number;
    occurrence: OccurrenceView;      // FINALIZED and AVAILABLE
  };
};
type AckRequest = {
  leaseToken: string;
  localCommitId: string;             // bounded diagnostic ID, not proof
};
type AckResponse = {
  result: "ACKNOWLEDGED" | "ALREADY_ACKNOWLEDGED";
  deliveryId: string;
  acknowledgedAt: Rfc3339Utc;
  laneCursor: {laneId: Bytes32; sequence: Uint64String; eventId: Bytes32};
  requestId: string;
};
type NackRequest = {
  leaseToken: string;
  reasonCode: "TRANSIENT_HANDLER_ERROR" | "LOCAL_STORAGE_ERROR" | "VALIDATION_FAILED";
};
```

Lease30000ms фиксирована исходной конфигурацией. R1 не продлевает lease и не предлагает infinite visibility timeout. Handler должен завершить локальную транзакцию за этот интервал; длительное внешнее действие оформляется отдельным effect_outbox. Client timestamps не управляют lease expiry. NACK возвращает `state:"RETRY"|"DLQ"`, attemptNumber и optional nextAttemptAt. Retry full jitter с base1s/cap60s. Десятая неудачная попытка либо expiration приводит к DLQ; cursor остается на предшественнике. Отказ локальной validation дополнительно сообщает operator о нарушении интеграции; ACK не отправляется.

ACK выполняется только после успешного локального commit. Повтор принятого ACK с тем же token возвращает200, даже если original lease уже истекла. Неизвестный/stale token получает409 `LEASE_STALE`; неверный scoped principal403. Изменение eventId/sequence в ACK невозможно: этих полей нет в запросе. Потеря ACK не требует повторного бизнес-эффекта: новая delivery того же event обрабатывается local inbox как duplicate, затем подтверждается ее актуальным token.

Перед выдачей reader проверяет весь finalized валидный доступный prefix и отсутствие authentic conflict. После DLQ следующая sequence lane не выдается. Replay доступен только operator/owner с reason; он возвращает тот же eventId, lane, sequence с новым replayGeneration. Replay не меняет историю, не чинит schema сам и не обходит GAP/CONFLICT. API «skip», «mark applied без commit», «force valid» и «ack range» отсутствуют.

## 8.8. Checkpoint API

`POST /v1/checkpoints` принимает exact object: protocolVersion1, chainId, registry, appId, streamId, producer, producerEpoch, lastSequence, lastEventId, issuedAtMs, signature и optional expectedCheckpointId. Типы аналогичны event. Не допускаются payload, eventType и serviceClass. Все uint64 остаются строками. Для0 lastSequence обязателен zero lastEventId; для >0 — nonzero. Сервер проверяет отдельный EIP-712 тип Checkpoint, producer scope и canonical signature.

Идемпотентность — computed checkpointId; optional Idempotency-Key должен совпасть. Успешный ответ `{checkpointId, result, relayOperationId, statusUrl, requestId}` с202/200. Relayer оплачивает отдельную tx в рамках явной policy/budget; intake checkpoint не доказывает completeness. Read DTO содержит подписанное statement, occurrences, evidenceState OBSERVED/FINALIZED_UNRESOLVED/SATISFIED/CONFLICT/ORPHANED, отдельные authorization/chainState, verifiedThroughSequence и reasonCodes. SATISFIED требует finalized checkpoint и полного prefix из authorized/VALID/AVAILABLE событий с canonical FINALIZED occurrence для каждого. Если tail еще не получен после checkpoint finality, остается FINALIZED_UNRESOLVED. Поздний меньший checkpoint не заменяет автоматически более высокий SATISFIED checkpoint и не удаляется.

## 8.9. SSE как канал уведомлений

`GET /v1/notifications?appId=...` использует `Accept: text/event-stream`. Auth тот же scoped principal. Browser использует BFF cookie session либо streaming fetch с Authorization; API key в query string запрещен. Поддерживаемые event types: `event_changed`, `lane_blocked`, `checkpoint_changed`, `delivery_ready`, `operation_changed`, `system_halted`. Data содержит reference IDs, revision и timestamp, не полный payload и не leaseToken.

```text
id: <opaque-notification-cursor>
event: event_changed
data: {"eventId":"<bytes32>","revision":"17","occurredAt":"<RFC3339>"}

: heartbeat

```

Это схема формата, а не валидный golden event: placeholders заменяются проверенными значениями. Heartbeat — каждые15s. Очередь максимум1000 hints на connection; slow client отключается, очереди не растут без границы. Last-Event-ID дает только best-effort восстановление из ограниченного буфера. Если cursor неизвестен/утрачен, сервер до открытия stream возвращает409 `SSE_RESYNC_REQUIRED`; клиент обновляет snapshot и подписывается заново. SSE reconnect никогда не продвигает consumer cursor и не renew-ит delivery lease. API ограничивает соединения на principal; конкретный лимит задает versioned эксплуатационная конфигурация.

## 8.10. Административный control API

Control routes являются модулями существующих publisher/reader, отдельный control daemon не обязателен. BFF не передает клиентские `actorId`/roles как доверенные headers. Downstream получает аутентифицированный server principal и проверенный actor context; либо BFF вызывает общую authorization service с user context. Owner service key BFF не должен превращать viewer в owner.

Каждая mutation имеет `Idempotency-Key: <UUID>` и body с `reason`1..500 characters; при изменении versioned объекта — `expectedRevision` decimal string. Этот общий UUID-режим **не применяется** к `/events` и `/checkpoints`, где key равен digest. Ключ scoped по principal+action. При повторе canonical request digest должен совпасть, иначе409 `IDEMPOTENCY_KEY_REUSED`. В operation хранится exact selection/reference, а не повторно исполняемый неограниченный UI filter.

| Endpoint | Владелец / роль | Body сверх reason/revision | Ограничение |
|---|---|---|---|
| `POST /v1/control/policy-versions` | Publisher; operator/owner | `baseVersion`, `changes` | Только whitelist scheduler/quotas/budget; exact validation schema |
| `POST /v1/control/policy-versions/{version}/validate` | Publisher; operator/owner | `simulationWindow` optional | Dry run, без activation/tx |
| `POST /v1/control/policy-versions/{version}/activate` | Publisher; operator/owner | `expectedActiveVersion` | Только ранее validated digest |
| `POST /v1/control/runtime/pause` | Owning service; operator/owner | `target:"intake"\|"dispatch"\|"both"` | Не отменяет уже подписанную tx; reading/ACK остаются доступны |
| `POST /v1/control/runtime/resume` | Owning service; operator/owner | такой же target | HALT требует отдельного устранения причины |
| `POST /v1/control/attempts/{attemptId}/reconcile` | Publisher; operator/owner | без event overrides | Запускает штатную проверку nonce/hash, не force success |
| `POST /v1/control/publications/{publicationId}/retrieval-retries` | Reader; operator/owner | optional allowed source selector | Сохраняет первоначальную evidence |
| `POST /v1/control/scans` | Reader; operator/owner | `fromBlock`, `toBlock` decimal strings | Bounded range, без переписывания finalized anchor |
| `GET /v1/control/subscriptions/{subscriptionId}/dlq/{deliveryId}/replay-preview` | Reader; operator/owner, делегированный `deliveries:read` для подписки | Возвращает поколение, позицию, последнюю ошибку и текущую блокировку | Диагностика без изменения доставки |
| `POST /v1/control/subscriptions/{subscriptionId}/dlq/{deliveryId}/replays` | Reader; operator/owner | без sequence overrides | Только после проверки текущих блокировок. Необязательный `expectedGeneration` привязывает команду к показанному поколению. При несовпадении возвращается 409 REVISION_CONFLICT. |
| `POST /v1/control/benchmark-runs` | Publisher control; benchmark_runner/operator/owner | `profileId`, `seed`, `dryRun`, `budgetLimitWei` | Разрешенный профиль/окружение; dryRun без chain spend |
| `POST /v1/control/benchmark-runs/{runId}/stop` | Publisher control; benchmark_runner/operator/owner | без произвольной команды | Safe stop новых admissions; reconcile отправленного |
| `POST /v1/control/benchmark-runs/{runId}/exports` | Publisher control; benchmark_runner/operator/owner | `format:"research-bundle"` | Без secrets, сохраняет run manifest |

Изменения chainId, registry, protocol codec, manifest/producerEpoch и исторической schema content не входят в онлайн policy changes R1. Активация policy влияет на новые admissions; существующие acceptedAt/deadline/policyVersion не переписываются. Simulation показывает projected effect, ограничения и размер выбранного набора; она не называется измеренным исходом сети.

Принятие mutation возвращает202 `{operationId,status:"PENDING",statusUrl,requestId}` после commit и `Location`. Повтор завершенной операции возвращает200 с прежним результатом; повтор незавершенной —202 с тем же operationId. `GET /v1/control/operations/{id}` возвращает action, actor display ID в scope, target refs, state PENDING/RUNNING/SUCCEEDED/FAILED, timestamps, safe result/error. HTTP timeout не означает, что действие отменено: UI сохраняет key/operationId и выполняет lookup. Если потерян даже первый response, повторяет точно тот же key/body.

### 8.10.1. Policy read/edit и safe flush

`GET /v1/control/policy-versions?appId=...` возвращает snapshot Page<PolicyView>; `GET /v1/control/policy-versions/current?appId=...` — active version; `GET /v1/control/policy-versions/{version}?appId=...` — draft/immutable version. Scope config:read, роль viewer+. PolicyView содержит appId, version, baseVersion, revision decimal string, state DRAFT/VALIDATED/ACTIVE/RETIRED, document, configDigest, optional validationReport/activatedAt. Секретные configuration values отсутствуют.

`PATCH /v1/control/policy-versions/{version}` принимает `{appId,expectedRevision,changes,reason}` с mutation UUID. Только DRAFT; applied changes проходят strict whitelist schema, каждая draft revision сохраняется в audit/history. Validate фиксирует immutable digest/version; PATCH для VALIDATED/ACTIVE/RETIRED возвращает409 POLICY_IMMUTABLE. Активация проверяет именно этот digest и expected active version. Default values явно присутствуют в validated document, не вычисляются по новой версии кода задним числом.

`POST /v1/control/scheduler/flush` принимает `{appId,expectedRevision,reason}` с mutation UUID, scope scheduler:operate, operator/owner. expectedRevision относится к runtime control revision. Действие создает durable wake-up/tick, отменяя только discretionary WAIT этой decision. Оно сохраняет admission authorization, lane prefix, actual batch limit, quotas, gas feasibility, budget и nonce safety. Пустая очередь завершается SUCCEEDED с result NO_ELIGIBLE_EVENTS; невозможность отправки дает typed BLOCKED reason в result, не fake txHash. Никакой endpoint произвольного fee replacement либо raw send из UI не предоставляется.

### 8.10.2. BFF login, logout и session

Эти routes принадлежат dashboard на том же origin, префикс `/bff/v1`; они используют server session, а не producer API key. Правила cookie/CSRF/Argon2id — [10_SECURITY](10_SECURITY.md). Responses всегда no-store; auth bodies и cookie полностью redacted. Cookie `__Host-bb_session` Secure/HttpOnly/SameSite=Strict/Path=/ без Domain применяется в production; local-demo исключение строго явно настроено.

| Endpoint | Request | Response / ограничения |
|---|---|---|
| `POST /bff/v1/auth/login` | `{login,password}` | 200 SessionView + Set-Cookie; Origin/rate limit; новая session identity |
| `GET /bff/v1/auth/session` | Cookie | 200 SessionView либо401; обновляет idle expiry в пределах absolute expiry |
| `POST /bff/v1/auth/logout` | `{}` + CSRF header | 204 после server revoke и clearing cookie; повтор безопасен |
| `POST /bff/v1/auth/password` | `{currentPassword,newPassword}` + CSRF | 204 после update и revoke всех sessions; требуется новый login |

Login — normalized ASCII3..64 `[a-z0-9._-]`; password вводится как есть без незаметной Unicode normalization/trimming. Для роли owner допустима любая строка Unicode, включая пустую, в пределах общего размера тела запроса. Для остальных ролей новый пароль содержит минимум 12 символов и максимум 1024 UTF-8 bytes; параметры Argon2id фиксирует security configuration. Ошибка login всегда401 INVALID_CREDENTIALS без различия «пользователь отсутствует/неверный пароль». Login требует проверенного Origin, но еще не имеет session-bound CSRF token; subsequent mutations требуют `X-CSRF-Token` и Origin. CSRF token возвращается только в SessionView текущему пользователю и хранится browser только в памяти.

SessionView: `{userId,login,displayName,role,appIds,scopes,jobGrants,csrfToken,issuedAt,idleExpiresAt,absoluteExpiresAt,authRevision,requestId}`. Session cookie secret в JSON не возвращается. Idle default30min, absolute8h. Disable user, password/role/scopes change отзывает прежние sessions; клиент получает401 и перечитывает свою identity после login. CLI без Origin использует соответствующий Bearer route, не имитирует cookie BFF.

### 8.10.3. Owner users и API keys

Routes доступны только owner в его app/admin scope; UI не является дополнительным разрешением. Нет public signup, HTTP bootstrap owner и восстановления по универсальному секрету. Bootstrap/recovery — локальная audited CLI-процедура. User и key IDs являются opaque UUID; отображаемый label не authority.

| Endpoint | Body / результат | Ограничение |
|---|---|---|
| `GET /v1/control/users` | Page<UserView> | Owner; без password hash |
| `POST /v1/control/users` | `{login,displayName,initialPassword,role,appIds,scopes,jobGrants,reason}` | UUID idempotency; 201 user+operationId после commit |
| `PATCH /v1/control/users/{userId}` | `{expectedRevision,displayName?,role?,appIds?,scopes?,jobGrants?,status?,reason}` | status ACTIVE/DISABLED; owner, revoke affected sessions |
| `POST /v1/control/users/{userId}/password` | `{expectedRevision,newPassword,reason}` | Owner reset; sessions revoked, без отправки пароля по email |
| `GET /v1/control/api-keys` | Page<ApiKeyView> | Owner; никогда не plaintext secret |
| `POST /v1/control/api-keys` | `{label,ownerId,scopes,appIds,producerEpochs,serviceClasses,expiresAt,reason}` | Owner; UUID idempotency; 201 single-use secret response |
| `POST /v1/control/api-keys/{keyId}/revoke` | `{expectedRevision,reason}` | Owner; немедленный committed revoke, повтор идемпотентен |

DisplayName/label1..120 characters. Arrays scopes/appIds/producers bounded≤100; role один из owner/operator/viewer/benchmark_runner. `producerEpochs` — array объектов `{producer,producerEpoch}`; serviceClasses — subset1,2,3. ownerId задает ответственность за credential, но не наследует автоматически admin role/scopes этого пользователя; каждое действие требует собственного grant. Producer/consumer keys не становятся owner из-за ownerId. Grants не выходят за app permissions управляющего owner и fixed producer manifest. `expiresAt` обязателен в prod-like и не далее90 суток; отсутствие допускается только явно local-demo. Понижение/disable последнего active owner возвращает409 LAST_OWNER_REQUIRED. Hard DELETE пользователей и keys не предусмотрен: история сохраняется.

UserView: id,login,displayName,role,appIds,scopes,jobGrants,status,revision,createdAt,updatedAt. JobGrants типизирован по24.4; его изменение повышает authRevision/отзывает sessions; default empty не разрешает публикацию. ApiKeyView: keyId,label,ownerId,scopes,appIds,producerEpochs,serviceClasses,createdAt,expiresAt,optional revokedAt/lastUsedAt,revision. Секрет формируется256-bit CSPRNG, проверочное SHA-256 значение хранится сервером; password hashing использует отдельный Argon2id, не алгоритм API key. Формат credential `bbk_<keyId>.<base64url-secret>` закрепляется shared auth parser; keyId lookup не раскрывается auth error.

Первый successful201 создания key содержит `{key:ApiKeyView,apiKey,operationId,requestId}`. `apiKey` возвращается только в этом response и не сохраняется в operation/audit/snapshot/cache. Это намеренное исключение из replay body обычной mutation. Если response потерян, повтор того же key/body возвращает200 `{key,secretUnavailable:true,operationId,requestId}` без нового secret; owner отзывает неизвестный credential и создает новый с новым UUID. Новый key не создается автоматически на duplicate. Синхронные user/key mutations возвращают200/201 с уже SUCCEEDED operation; остальные control jobs сохраняют общий202/PENDING контракт. Уже revoked key проверяется на каждом write; read auth cache≤5s по security policy.

### 8.10.4. Benchmark read и скачивание артефактов

`GET /v1/control/benchmark-runs?appId=...` возвращает snapshot Page<BenchmarkRunView>. `GET /v1/control/benchmark-runs/{runId}` возвращает immutable parameters, run manifest, seed decimal string, environment mode LOCAL_SIMULATION/DEVNET/TESTNET, lifecycle, completeness, progress counters, startedAt/finishedAt при наличии, unresolved attempts count и ссылки на артефакты. Требуется benchmarks:read и разрешенный run/app; benchmark_runner ограничен своим стендом.

Lifecycle: PREPARING/RUNNING/STOPPING/COMPLETED/STOPPED/FAILED. Отдельное completeness: COMPLETE/CENSORED/UNRESOLVED. STOPPED с unresolved tx не называется полностью завершенным исследованием; последующий reconcile сохраняет историю изменений. Start response202 содержит operationId и выделенный runId; параметры после старта не меняются. DryRun создает результат проверки feasibility/cost bounds и не инициирует chain spend. Stop прекращает генерацию/admission, продолжает необходимый reconcile. Повтор исследования создает новый runId с optional rerunOf, не переписывает старый seed/results.

`GET /v1/control/benchmark-runs/{runId}/artifacts` возвращает ArtifactView[] с id,kind,sha256,byteLength decimal string,mediaType,requiresPayloadScope,createdAt и relative downloadUrl. `GET /v1/control/benchmark-runs/{runId}/artifacts/{artifactId}/download` проверяет run scope заново и возвращает200 stream с безопасным Content-Disposition attachment filename, фиксированным mediaType, Content-Length и hash metadata. Artifact storage URI не принимается от клиента. Нельзя перенаправлять Authorization на другой host или формировать arbitrary S3 URL из query.

Export POST из основной таблицы дополнительно принимает optional `includePayload` (default false). Для true обязательны payload:read и audit; соответствующий artifact отмечается requiresPayloadScope=true, и его последующее скачивание снова проверяет этот scope. Default research/support bundle содержит параметры, IDs, агрегаты и sanitized traces, без keys, cookies, raw signed tx или пользовательских payload. Контракт воспроизводимости и обязательный состав research bundle определяет [13_BENCHMARKS](13_BENCHMARKS.md).

## 8.11. Error contract

Все business errors, включая schema validation и auth, нормализуются в один envelope. Внешние RPC exception objects не выдаются клиенту напрямую.

```typescript
type ApiError = {
  error: {
    code: string;
    message: string;                 // короткое human-readable объяснение
    requestId: string;
    retryable: boolean;
    details: Record<string, unknown>; // bounded allowlisted metadata only
  };
};
```

| HTTP | Code | Retryable | Поведение клиента |
|---|---|---|---|
| 400 | INVALID_REQUEST / UNKNOWN_FIELD / UNSUPPORTED_FILTER | false | Исправить запрос/SDK |
| 401 | AUTHENTICATION_REQUIRED / INVALID_API_KEY / INVALID_CREDENTIALS | false | Обновить credential, не retry loop |
| 403 | SCOPE_DENIED / PRODUCER_NOT_ALLOWED / CLASS_NOT_ALLOWED | false | Исправить разрешения/конфигурацию |
| 404 | NOT_FOUND | false | Проверить ID/scope; не угадывать соседние ID |
| 409 | IDEMPOTENCY_KEY_MISMATCH / EXPECTED_EVENT_ID_MISMATCH / EXPECTED_CHECKPOINT_ID_MISMATCH | false | Ошибка canonical encoding/SDK |
| 409 | SEQUENCE_CONFLICT | false | Остановить lane, сохранить evidence, уведомить operator |
| 409 | PREDECESSOR_UNKNOWN | true | Восстановить predecessor и повторить тот же envelope |
| 409 | LEASE_STALE / CURSOR_CONTEXT_MISMATCH | false | Получить текущую delivery/новый snapshot |
| 409 | REVISION_CONFLICT / IDEMPOTENCY_KEY_REUSED / POLICY_IMMUTABLE / LAST_OWNER_REQUIRED | false | Перечитать объект; не blind retry измененного body |
| 409 | SSE_RESYNC_REQUIRED | false | Обновить snapshot, затем reconnect |
| 410 | CURSOR_EXPIRED | false | Новый snapshot |
| 413 | PAYLOAD_TOO_LARGE / REQUEST_TOO_LARGE | false | Не дробить одно событие автоматически; исправить source |
| 415 | UNSUPPORTED_MEDIA_TYPE / CONTENT_ENCODING_UNSUPPORTED | false | Исправить HTTP headers/body |
| 422 | INVALID_SIGNATURE / DOMAIN_MISMATCH / SCHEMA_INVALID / SCHEMA_UNKNOWN | false | Ошибка producer/configuration |
| 422 | FILTER_TOO_BROAD / POLICY_INVALID | false | Сузить запрос/исправить draft |
| 429 | RATE_LIMITED / PRODUCER_BACKLOG_FULL / URGENT_QUOTA_EXCEEDED / SNAPSHOT_LIMIT | true | Соблюдать Retry-After + jitter |
| 503 | GLOBAL_BACKLOG_FULL / INTAKE_PAUSED / DEPENDENCY_UNAVAILABLE / SNAPSHOT_BUILD_BUSY | true | Сохранить outbox; backoff; не пересоздавать event |
| 503 | SYSTEM_HALTED | false | Operator устраняет основание HALT |
| 500 | INTERNAL_ERROR | true | Повторить идемпотентно; коррелировать по requestId |

429/503 с временным ограничением должны содержать `Retry-After` в целых seconds. Это не гарантия освобождения quota. HTTP500 или сетевой timeout после write означает неизвестный итог; повторяется прежний stable key. details допускает field paths, expected sequence, conflict ID, operation ID и limit name; запрещены raw payload, подписи/tokens credentials и stack traces. Полный audit сохраняется сервером по security policy.

## 8.12. Health, совместимость и приемка контракта

`GET /health/live` сообщает жизнеспособность процесса без обращения к RPC. `GET /health/ready` сообщает готовность именно его функций: migration compatibility, DB connectivity, manifest integrity и отсутствие критического HALT. Временная недоступность RPC не обязана отключать admission при доступной bounded queue, но отражается degraded status. `/metrics` закрыт network/auth policy и не раскрывает payload/high-cardinality secrets. Эти служебные paths не входят в JSON business pagination.

Breaking changes envelope, hash/formula или semantic meaning требуют новой версии протокола/API, отдельного ADR и fixtures. Additive optional read fields допустимы в v1; новые required write fields — нет. OpenAPI собирается из executable shared schemas; generated TypeScript client/contract fixtures проходят проверку на отсутствие drift. Примеры в документах не заменяют cryptographic golden vectors.

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-API-001 | Реализовать strict canonical `/v1` DTO с decimal strings uint64/uint256 | P0 | Generated schema/SDK round-trip boundary fixtures |
| REQ-API-002 | Запрещать unknown fields, duplicate JSON keys, неканонические bytes и oversized input | P0 | Negative API fuzz/contract cases |
| REQ-API-003 | Проверять scoped API auth независимо от signature; content требует payload:read, delivery требует scoped payload permission | P0 | Scope/domain/signature matrix |
| REQ-API-004 | `/events` возвращает202 только после durable commit,200 для duplicate | P0 | Concurrent duplicates и connection loss при commit |
| REQ-API-005 | Idempotency-Key события должен совпадать с computed eventId | P0 | Missing/correct/mismatched keys |
| REQ-API-006 | Intake должен отвечать заданными кодами на conflict/predecessor/domain/limits | P0 | Контракт каждого error row |
| REQ-API-007 | Read DTO должен раздельно показывать verification/occurrence/availability | P0 | Составные status fixtures и отсутствие ложного verified |
| REQ-API-008 | Pagination cursor связывать с scope/filter/sort/snapshot; не использовать offset | P0 | Concurrent updates, expiration, tampering, scope change |
| REQ-API-009 | Snapshot overflow должен быть явной ошибкой, не тихим усечением | P1 | >100000 matching rows и истечение TTL |
| REQ-API-010 | Poll выдавать только eligible lane head с durable lease30000ms | P0 | Concurrent clients, missing predecessor, invalid record |
| REQ-API-011 | ACK повторяем, scoped и fenced; ACK не принимает произвольный cursor | P0 | Lost ACK, expired lease, повтор принятого ACK |
| REQ-API-012 | DLQ/replay не обходят sequence, conflict и local commit | P0 | Десять retries, replay generation, blocked next event |
| REQ-API-013 | SSE использовать только как bounded hint, с восстановлением через snapshot/poll | P0 | Overflow1000, slow client, unknown Last-Event-ID |
| REQ-API-014 | Checkpoint API должен использовать отдельный подписанный EIP-712 тип | P1 | Event signature непригодна для checkpoint и наоборот |
| REQ-API-015 | Control mutations должны иметь operationId, revision guard и stable idempotency | P0 | Timeout lookup и duplicate mutation |
| REQ-API-016 | BFF не должен передавать пользовательские actor headers как authority | P0 | Viewer→owner escalation negative tests |
| REQ-API-017 | Policy activation не изменяет исторические admissions или fixed manifest | P0 | Old/new event policy receipts; forbidden field update |
| REQ-API-018 | Ошибки и diagnostics не раскрывают payload, credentials и stack traces | P0 | Secret canaries и response/log review |
| REQ-API-019 | Сгенерированные schemas/client должны совпадать с runtime validation | P0 | OpenAPI drift gate и contract suite |
| REQ-API-020 | Health должен различать process health, readiness и chain dependency degradation | P1 | DB/RPC/HALT failure matrix |
| REQ-API-021 | BFF login/session/logout/password должны соблюдать server session, Origin, CSRF и revoke semantics | P0 | Session fixation, timeout, role change и CSRF E2E |
| REQ-API-022 | Owner APIs должны выдавать secret один раз, запрещать чтение plaintext и потерю последнего owner | P0 | Lost issuance response, revoke/reissue, last owner guard |
| REQ-API-023 | Policy draft edit/read и safe flush должны иметь revision guards и сохранять publication constraints | P0 | Concurrent edit, immutable validated version, budget-blocked flush |
| REQ-API-024 | Benchmark metadata/artifact download должны соблюдать scope, payload permission и completeness semantics | P1 | Scoped download, sanitized export, stopped/unresolved run |

## Дополнение v1.1: Jobs и Workspace API

Нормативные endpoint/body/status/error/role contracts находятся в [24.4–24.6](24_LOCAL_CRUD_AND_CLOUD.md). Они входят в общий OpenAPI и typed SDK; документация API не может ограничиваться исходными event/control routes.

- Demo-producer владеет `/v1/job-drafts`, item PATCH/DELETE, publish и `/v1/job-commands/{id}`. BFF предоставляет `/bff/v1/jobs/drafts` и `/bff/v1/jobs/commands`. Только authenticated internal forwarding с проверенным actor; подпись producer API envelope не подменяется cookie.
- BFF владеет `/bff/v1/workspaces`, profile/views/notes/membership provisioning, `/bff/v1/cloud-operations` и `/bff/v1/cloud-health`. Cloud SQL доступен только BFF с tenant/actor filtering. Public signup по-прежнему отсутствует.
- UUID Idempotency-Key для новых mutations не заменяет eventId-idempotency исходного event admission. Local и remote command receipts атомарны со своими данными. Неопределённый commit вызывает safe same-key recovery, не новый command.
- expectedRevision обязателен для mutable PATCH/DELETE/publish. DELETE200 подтверждает фактическое удаление DRAFT/view/note; его audit/receipt сохраняется. Отсутствует DELETE подписанных events/occurrences.
- Response formats строго перечислены в24. Для cloud live lists явно `consistency=LIVE`; materialized snapshot convention исходных history/events routes не меняется. Ошибки используют общий envelope, без secret/sql/raw provider exception.

Расширение OpenAPI включает schemas JobDraftView/JobCommandOutcome/Workspace/Profile/SavedView/EventNote/CloudOperation, security schemes без browser DSN, examples всех409/503 исходов и contract tests. Общие uint64/hex/body-limit правила сохраняются; более строгие limits новых routes имеют приоритет в своём scope.

## Дополнение курсовой ветки: контекст и исследовательские исполнители

Новые маршруты BFF дополняют существующие simulation routes; исторический `bb1-core-sender-v1` и его результаты сохраняются. Авторизация использует действующую server session, app scope и CSRF/Origin для mutations. Успешные research DTO строго соответствуют `@blobbus/config/benchmark-research`; requestId доступен в общем `X-Request-ID`, а error envelope содержит безопасный requestId. Произвольные CLI arguments, файловые пути, RPC URL и ключи в клиентские DTO не входят.

| Маршрут | Назначение и существенный контракт |
|---|---|
| `GET /bff/v1/deployment-context` | Текущие appId, chainId, Registry, manifest SHA-256, безопасное имя источника reader и время наблюдения. Требует session с доступом к app. Признаки конфигурации не означают readiness/finality. |
| `GET /bff/v1/benchmark-network/capabilities` | Server-owned source/config/workload IDs, поддержанный B7, лимит бюджета, CONFIGURED/DISABLED и причины. Наличие конфигурации не заменяет live preflight. |
| `POST /bff/v1/benchmark-network/preflight` | Строгая selection, явное разрешение расходов, проверка pinned EL/CL/domain/policy/workload и enforceable sender ceiling. Без публикации; SHA-256 проверки действует 60 секунд. Общий server deadline 90 секунд. |
| `POST /bff/v1/benchmark-network/runs`; `GET /runs`, `GET /runs/:runId` | Start связывает selection/reviewId/reviewSha256/reason и UUID Idempotency-Key. Повторная проверка ограничена 90 секундами. Durable run сохраняется перед admission; list/detail возвращают текущий статус и отдельные canonical/provisional/reserved расходы. |
| `POST /bff/v1/benchmark-network/runs/:runId/stop`, `/resume`; `GET /export` | Stop сохраняется до прекращения новых admissions; UNKNOWN не исчезает. Resume требует текущую session и сохраняет run identity. Export включает безопасный результат и прежние terminal snapshots, с Content-Digest, без подписанных envelopes и credentials. |
| `GET /bff/v1/research-benchmarks/catalog`; `POST /preflights`, `GET /preflights/:reviewId` | Версионированные 24 варианта и пределы diagnostic smoke. Preflight асинхронный; POST принимает плоскую selection + reason, UUID key. Preview фиксирует модель, подписанный вход, ресурсы и SHA-256. |
| `POST /bff/v1/research-benchmarks/runs`; `GET /runs`, `GET /runs/:runId`; `POST /runs/:runId/stop` | Start принимает reviewId/previewSha256/reason и UUID key. Собственный worker под flock, WAL/FULL journal, один активный run, durable stop/restart. Нельзя менять selection посредством Start. |
| `GET /bff/v1/research-benchmarks/runs/:runId/report`, `/report/download?sha256=...` | Модельный отчёт с `source=SIMULATED_EXOGENOUS`, `evidenceClass=LOCAL_SIMULATION`, охватом и закреплённым SHA-256. Статус автоматического replay читается отдельно из `GET /runs/:runId` (`verification`); поле отчёта `replayStatus=NOT_CHECKED_BY_REPORT_COMMAND` само по себе не подтверждает replay. Content-Digest хеширует точные байты скачиваемого JSON. |

Для research mutations разрешены owner/operator/benchmark_runner с `benchmarks:read` и app scope; пользователь меняет только собственные исследовательские запуски. `operations:read` позволяет читать доступные чужие результаты, но не выдаёт право их остановки. Для сетевых mutations дополнительно нужны owner/operator, `config:read` и `scheduler:operate`: роль симуляционного исследователя не получает права production publisher. Секреты исходящих соединений задаются серверными файлами; пользовательская session не записывается в network journal.

Research UI ограничен seed 1, pseudorandom/medium, разрешёнными сценариями, 10 000 предложений и 30 000 операций «предложение × политика», 512 MiB heap, 256 MiB output, 600 секундами плюс 30 секундами на завершение. Полная матрица training/held-out выполняется отдельными CLI-командами. Ошибки лимитов, несовместимые сочетания, stale preview, busy run и недоступность storage различаются кодами. Это ограничение интерактивного сервиса не отменяет полного исследовательского объёма.

Сетевой исполнитель использует реальный production publisher B7 и независимый reader. `applied: null` прямо обозначает отсутствие наблюдения consumer. Полный расход относится к выделенному payer в окне; дополнительный трафик этого payer исключает утверждение о точной стоимости выбранного workload. Настройка, команды подготовки и границы измерения приведены в [NETWORK_BENCHMARKS.md](../apps/dashboard/NETWORK_BENCHMARKS.md), research CLI — в [README runner](../apps/benchmark-runner/README.md).

## 8.13. Первоначальная настройка администратора

| Endpoint | Контракт |
|---|---|
| `GET /bff/v1/auth/setup` | Публичный no-store статус `REQUIRED`, `COMPLETE` или `DISABLED` и `canEnablePublishing`. Не возвращает код, имена существующих пользователей или конфигурационные секреты. |
| `POST /bff/v1/auth/setup` | Только до первого owner, точный Origin и 256-bit setup code. Строгий DTO `{setupCode, login, displayName, password, allowPublishing}`; 201 `{created:true, login, requestId}`. Роль, app/scopes и lanes задаёт сервер. |

Неверный код даёт 403 `SETUP_CODE_INVALID`; существующий владелец — 409 `OWNER_EXISTS`; отключённый web bootstrap — 503 `SETUP_DISABLED`; превышение лимита — 429 `LOGIN_RATE_LIMITED`. Неверный DTO и лишние поля отклоняются. До password hashing применяются постоянные rate limits и constant-time code comparison. Отдельной HTTP-команды восстановления владельца нет. CLI и HTTP bootstrap используют одну DB lock и append-only `BOOTSTRAP_OWNER` audit. После 201 интерфейс вызывает обычный `/auth/login`; создание owner не выдаёт браузеру особую сессию и не обходит cookie/CSRF правила. При неизвестном исходе клиент предлагает обычный вход, сохраняя введённый логин, без автоматического повторного создания.

`BB_SETUP_KEY_FILE` — закрытый серверный файл кода; локальный launcher создаёт его атомарно. `make setup-code` раскрывает код только явному локальному оператору и только пока owner отсутствует. Лог обычного запуска и публичный статус кода не содержат.
