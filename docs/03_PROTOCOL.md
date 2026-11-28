# 03. Прикладной протокол BB-1

Это нормативное описание бинарной совместимости. При любом изменении порядка полей, типов, domain или codec требуется новая версия протокола и отдельные fixtures. Изменения UI, scheduler weights и RPC endpoint не меняют eventId.

## 1. Представления и константы

| Значение | BB-1 |
|---|---|
| Protocol / codec version | 1 / 1 |
| Magic | bytes8 `0x424c4f4242555331` — ASCII `BLOBBUS1` |
| Hash | Ethereum Keccak-256, не NIST SHA3-256 |
| Signature | ECDSA secp256k1, 65 bytes r ∥ s ∥ v, low-s, v=27/28 |
| Max payload | 8192 bytes |
| Max records | 256 |
| Max ABI batch | 126972 bytes |
| Blob | 4096 field elements ×32 bytes =131072 bytes |
| App data capacity | 4096×31=126976 bytes, включая 4-byte length |

API использует lowercase hex с `0x`; двоичные значения не хешируются как строки hex. uint64/uint256 в JSON передаются десятичными строками без знака, пробелов и ведущих нулей кроме самого `0`. Внутри TypeScript применяется bigint. Адрес сравнивается как 20 bytes; checksum casing отображения не влияет на подпись.

## 2. Идентификаторы приложения и потока

В deployment manifest хранятся явно назначенные ненулевые `appId`, `streamId`, `schemaId`. Система не выводит их из отображаемого заголовка UI. Для новых demo-настроек применяется одинаковая функция:

```text
namespace := ASCII lowercase, 3..63 bytes,
             regex ^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$
appId := keccak256(utf8("blobbus.app.v1:" + namespace))
streamName := ASCII lowercase, 1..63 bytes, regex ^[a-z0-9][a-z0-9._-]{0,62}$
streamId := keccak256(abi.encode(bytes32 appId, string streamName))
schemaId := keccak256(schemaFileBytes)
```

`schemaFileBytes` — точные UTF-8 bytes version-controlled JSON Schema файла без BOM; LF, финальный LF обязателен. Нельзя молча переформатировать схему без нового schemaId. Никакая семантическая эквивалентность JSON не используется для dedup. Manifest фиксирует SHA-256 всего файла для supply-chain контроля и schemaId по Keccak для протокола. Registry не проверяет соответствие ID имени. Выбранный namespace не дает глобального ownership: авторизация задается локальным manifest.

## 3. EIP-712 Event

Domain имеет **ровно** поля `name:string`, `version:string`, `chainId:uint256`, `verifyingContract:address`:

```text
name = "BlobBus"
version = "1"
chainId = фактический chainId целевой сети
verifyingContract = BlobBusRegistry
```

Точный type string:

```text
Event(bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 sequence,bytes32 previousEventId,bytes32 schemaId,uint32 eventType,uint64 createdAtMs,uint8 serviceClass,bytes32 payloadHash)
```

| Поле | Семантика и ограничения |
|---|---|
| appId | Ненулевой идентификатор application manifest |
| streamId | Ненулевой идентификатор потока; разрешен manifest |
| producer | Ненулевой EOA, разрешенный для app/stream/epoch |
| producerEpoch | uint64, R1 значение из фиксированного manifest; 0 допускается, если явно задан |
| sequence | uint64 от 1; непрерывный порядок только внутри lane |
| previousEventId | 0 для sequence=1; иначе digest предыдущего события lane |
| schemaId | Разрешенная неизменяемая схема payload |
| eventType | uint32, значение из manifest; demo 1..4 |
| createdAtMs | uint64 UTC milliseconds; диагностическое время producer |
| serviceClass | 1 urgent, 2 standard, 3 bulk; доступный класс ограничен auth/policy |
| payloadHash | keccak256 точных payload bytes |

Хеширование:

```text
EVENT_TYPEHASH = keccak256(utf8(exact type string))
structHash = keccak256(abi.encode(EVENT_TYPEHASH,
  appId, streamId, producer, producerEpoch, sequence,
  previousEventId, schemaId, eventType, createdAtMs,
  serviceClass, keccak256(payload)))
eventId = keccak256(0x1901 || domainSeparator || structHash)
```

Использовать проверенную библиотеку typed-data hashing и независимый Solidity тест. Ручная реализация криптопримитивов в production запрещена. `eventId` не включает signature, publisher, transactionHash, batchHash, position in batch и transport. Два разных валидных ECDSA представления подписи одного digest — повтор одного события. До нормализации подписи проверяются длина, диапазоны r/s, low-s и v. Compact EIP-2098 signatures не принимаются в BB-1.

EIP-712 сам по себе не обеспечивает replay protection [S01](20_SOURCES.md): защита задается domain, lane position, previousEventId и durable dedup. Повтор исходного события в другом batch сохраняет identity. Другой registry или chainId требует новой подписи и нового eventId. Агрегатор не включен в domain, поэтому direct fallback не требует переподписывать событие.

## 4. Lane, порядок и конфликты

```text
lane = (chainId, registry, appId, producer, producerEpoch, streamId)
position = (lane, sequence)
```

Сравнение lane выполняется по нормализованным bytes и целым значениям. Для ключа хранения допускается `laneId = keccak256(abi.encode(uint256 chainId,address registry,bytes32 appId,address producer,uint64 epoch,bytes32 streamId))`; это производный индекс, полные поля сохраняются.

Publisher intake допускает последовательность, если известен непрерывный predecessor в собственной durable queue или в finalized verified view. Reader может увидеть sequence=7 до 6: он сохраняет 7 и помечает application delivery BLOCKED_GAP. При поступлении 6 и всей предыдущей цепочки доставка разблокируется. Правило «отбросить nonce ниже уже виденного max» запрещено.

Одинаковый eventId присоединяет occurrence к существующему logical event. Разные eventId на одной позиции, подписанные разрешенным producer, создают evidence equivocation. Две подписи считаются конфликтом даже если бизнес-schema одной версии невалидна: настоящий автор подписал два разных обязательства. Невалидная подпись, неверный domain и неразрешенный producer не могут создавать authoritative conflict или блокировать чужую lane.

Один signed successor с `previousEventId`, не совпадающим с известным predecessor, означает несовместимую цепочку; reader сохраняет evidence и блокирует lane. Нельзя автоматически выбрать «первый увиденный», «более дорогой tx» или «более новый блок» как истину при конфликте подписей. Historical applied events становятся disputed; автоматический откат внешних эффектов не обещается.

## 5. Payload и demo schema

Payload — произвольные bytes в пределах схемы. Для demo применяется UTF-8 JSON без BOM, без duplicate object keys, без NaN/Infinity, без неизвестных свойств. Хешируется исходный byte buffer до parsing. Producer SDK сериализует поле один раз и сохраняет полученные bytes; retry никогда не вызывает повторную JSON-сериализацию.

Demo `eventType`: 1 `JobCreated`, 2 `JobStarted`, 3 `JobCompleted`, 4 `JobFailed`. Каждая схема фиксирует `jobId` как непустую ASCII строку до64 bytes и `executorId` до64 bytes. Тип1 дополнительно содержит `taskDigest` bytes32 и `requestedUnits` decimal string. Тип2 — `startedAtMs` decimal string. Тип3 — `resultDigest` bytes32, `finishedAtMs`, `consumedUnits` decimal string. Тип4 — `errorCode` из разрешенного enum и `finishedAtMs`; stack trace и исходные секретные входы не передаются.

Для одного demo job event sequence отражает одну producer lane. Business handler требует Create→Start→Complete/Fail; повтор терминального события с новым sequence — отдельная business validation ошибка, а не дубликат eventId. Handler не изменяет протокол и не удаляет валидное подписанное событие из истории. Пустой payload разрешается только отдельной явно разрешающей schema; demo schemas его запрещают.

## 6. ABI batch v1

```solidity
struct EventRecord {
    address producer;
    bytes32 streamId;
    uint64 producerEpoch;
    uint64 sequence;
    bytes32 previousEventId;
    bytes32 schemaId;
    uint32 eventType;
    uint64 createdAtMs;
    uint8 serviceClass;
    bytes payload;
    bytes signature;
}
// abi.encode(bytes8("BLOBBUS1"), uint16(1), uint256(chainId),
//            address(registry), bytes32(appId), EventRecord[] records)
```

Canonical ABI tuple string для records:

```text
(address,bytes32,uint64,uint64,bytes32,bytes32,uint32,uint64,uint8,bytes,bytes)[]
```

Batch header имеет 6 words, затем array length, n offsets и элементы. Для signatures длиной65 byte размер batch вычисляется точно:

```text
pad32(n) = 32 * ceil(n / 32)
encodedRecordBodyBytes(payloadLen) = 512 + pad32(payloadLen)
recordMarginalBytes(payloadLen) = 544 + pad32(payloadLen)
batchBytesLength = 224 + Σ recordMarginalBytes(payloadLen)
```

Размер включает signature dynamic length/padding, tuple header и array offset. Например, один record с payload4 bytes занимает **800 bytes**; один record с payload8192 bytes — **8960 bytes**. Предел count256 независим от byte cap: физически помещаются максимум232 records с пустым payload (если schema его допускает) либо220 records с payload1..32bytes. Число233 пустых records дало бы126976bytes и отвергается. Фактическая ABI длина кратна32, поэтому максимально достижимая длина под cap126972 —126944bytes. Сами calculations проверяются against Solidity/viem encoder, не становятся заменой фактической encode перед подписью tx. Transport frame добавляет еще4bytes только для blob. Fixed overhead224 распределяется между records для отчетной attribution отдельно; scheduler deficits списывают marginal bytes, а общий capacity включает overhead.

Порядок records внутри batch задается scheduler и входит в batchHash, но не меняет eventId. Prefix одной lane должен быть по sequence; interleave разных lane допускается. Reader не полагается на этот порядок для correctness и собирает зависимости самостоятельно.

Decoder до allocation проверяет total length, offsets, count, диапазоны ABI типов и динамические длины относительно общего ограниченного buffer. Затем выполняет decode→encode и требует byte equality с оригиналом. Следовательно, trailing bytes, ненулевой ABI padding, перекрывающиеся или альтернативные offsets, неверные integer padding и скрытые данные отвергаются. На decode действует лимит CPU/времени и глубины; вход ограничен126972bytes. При корректной канонической структуре payload8193bytes либо signature64bytes — семантическая ошибка отдельного record (INVALID/PARTIALLY_VALID), а не STRUCTURE_INVALID всего batch. Parser может использовать bounded slice без копирования такого payload; oversized record не получает дорогостоящую подпись/schema обработку, кроме минимальной проверки подлинного conflict evidence по установленной модели. ABI pointer за пределами buffer или ложная length, напротив, делает всю структуру invalid.

## 7. Blob framing

Псевдокод pack:

```text
assert 1 <= len(batchBytes) <= 126972
frame = u32be(len(batchBytes)) || batchBytes
frame = frame || zeroBytes(126976 - len(frame))
for i in 0..4095:
    blob[32*i] = 0
    blob[32*i+1 .. 32*i+31] = frame[31*i .. 31*i+30]
assert len(blob) == 131072
```

Unpack проверяет длину131072 и первый byte каждого field element=0, соединяет младшие31bytes, читает unsigned big-endian length, проверяет range, затем нулевой хвост и canonical ABI. В BB-1 это намеренно более узкий encoding, чем все возможные валидные field elements. Иной допустимый для Ethereum field element не становится допустимым BB-1 кадром.

`commitment` и `versionedHash` получаются проверенной KZG библиотекой согласно active network rules. Для version1 hash: `0x01 || sha256(commitment)[1:]`; это SHA-256 именно для versioned hash, тогда как event и batch используют Keccak. Не путать KZG blob proof, cell proofs PeerDAS и application signature. Ключи KZG trusted setup, их checksum и binding version закрепляются на M0.

## 8. Calldata

Вызов `publishCalldata` содержит **те же** batchBytes, без blob frame length prefix. `batchHash=keccak256(batchBytes)`. Reader берет tx input, проверяет адрес `to`, selector, strict decode аргументов и соответствие emitted metadata. Для BB-1 штатный publisher вызывает Registry непосредственно. Registry permissionless, поэтому чужой контракт может сделать internal call: reader R1 не обязан выполнять execution traces для извлечения calldata internal call; такая occurrence отмечается `UNSUPPORTED_INTERNAL_CALL`, не объявляется unavailable навечно без причины. Поддерживаемый путь R1 — прямой tx to Registry. Это ограничение также проверяется для blob registration.

Blob transaction и calldata transaction используют один event verifier. Различаются retrieval, proof и fee accounting. Смена транспорта не меняет payload и подпись. При direct fallback повторно используется сохраненный envelope, а не создается новая sequence.

## 9. Уровни проверки batch

| Проверка | Ошибка | Реакция |
|---|---|---|
| Canonical log/receipt, registry, tx, hash binding | Нет подтвержденного происхождения | Occurrence не считается canonical verified |
| Retrieval | Байтов нет | availability UNAVAILABLE, retry/backfill |
| Commitment/hash | Байты подменены | CORRUPT, source quarantine, retry другого источника |
| Frame/ABI/magic/version/context/count/length | Структурная ошибка или metadata mismatch | Весь batch STRUCTURE_INVALID; records не доставлять |
| Signature/domain/allowed producer/schema/field invariants отдельной записи | Неприемлемая запись при корректном batch | Record INVALID; batch PARTIALLY_VALID; независимые valid lane могут продолжаться |
| Подлинные несовместимые позиции/previous links | Equivocation | CONFLICT и block disputed lane, evidence сохранить |
| Все records валидны | Нет ошибок | Batch VALID; delivery все еще требует finality и contiguous prefix |

`messageCount` совпадает с числом records до dedup и до отбраковки individual invalid records. `byteLength` равно фактической длине ABI batch. Для blob нельзя доверять announced count при allocation. `PARTIALLY_VALID` включает структурно корректный batch с одним или несколькими неприемлемыми records, даже если валидных records ноль; это не означает частичную доставку обязательно. Valid duplicate records не делают batch partially valid.

## 10. Checkpoints и ограниченная полнота

```text
Checkpoint(bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 lastSequence,bytes32 lastEventId,uint64 issuedAtMs)
```

Тот же domain; `checkpointId` — typed digest. `issuedAtMs` диагностическое, не разрешает обойти current manifest. `lastSequence=0` требует zero lastEventId; положительное значение требует ненулевой lastEventId. Producer подписывает checkpoint для уже созданного устойчивого outbox prefix, но статус complete reader появится лишь после нахождения всех событий1..lastSequence и проверки цепочки.

Состояния evidence: `OBSERVED`, `FINALIZED_UNRESOLVED`, `SATISFIED`, `CONFLICT`, `ORPHANED`. Смысл SATISFIED: «в принятой истории имеются проверенные события этой lane до данного producer-signed checkpoint включительно». Каждое событие1..lastSequence должно быть authorized/VALID/AVAILABLE и иметь хотя бы одну canonical FINALIZED occurrence; одних подписанных bytes из произвольного off-chain источника недостаточно. Это не доказывает отсутствие последующих/скрытых событий или честность автора. Более старый совместимый checkpoint — исторический SATISFIED, а не конфликт. Два checkpoint на одинаковой sequence с разными lastEventId — CONFLICT. Checkpoint на более высокой sequence, совместимый с prefix, может временно быть unresolved из-за нехватки данных.

## 11. Требования протокола

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-PROTO-001 | Event digest точно соответствует типу и domain BB-1 и не зависит от подписи/пакета/транспорта | P0 | Cross-language golden vectors |
| REQ-PROTO-002 | Разрешены только 65-byte low-s ECDSA signatures с v27/28 и совпадением recovered producer | P0 | Positive/negative signature tests |
| REQ-PROTO-003 | Codec выполняет bounded strict decode и reencode equality | P0 | Fuzz offsets, padding, lengths, trailing bytes |
| REQ-PROTO-004 | Blob framing сохраняет точные bytes и нулевой padding; max batch126972 | P0 | Roundtrip и boundary fixtures |
| REQ-PROTO-005 | Reader отдельно проверяет происхождение occurrence, KZG/hash binding, структуру и individual records | P0 | Подмены каждого уровня |
| REQ-PROTO-006 | Late predecessor принимается; глобальный max-sequence filter запрещен | P0 | Sequence3→1→2 и recovery |
| REQ-PROTO-007 | Duplicate eventId не создает второй logical event или business effect | P0 | Cross-batch/cross-transport duplicate |
| REQ-PROTO-008 | Подлинная equivocation сохраняет обе версии и блокирует спорную lane | P0 | Double signature и incompatible predecessor |
| REQ-PROTO-009 | Структурная ошибка блокирует весь batch; record-level ошибка не блокирует независимые valid lane | P0 | Mixed batch test |
| REQ-PROTO-010 | Schema bytes, allowed producers/epochs и ID mapping закреплены manifest digest | P0 | Manifest tamper и schema revision tests |
| REQ-PROTO-011 | Checkpoint completeness ограничена конкретным signed prefix и finalized occurrence | P1 | Missing prefix, old compatible checkpoint, conflict |
| REQ-PROTO-012 | Прямой fallback сохраняет domain, payload, signature, eventId и lane position | P0 | Publisher timeout + direct publish + duplicate |
| REQ-PROTO-013 | Ограничение direct registry calls явно отражено в reader errors и deployment docs | P0 | Internal call negative integration test |
| REQ-PROTO-014 | uint64 boundaries и hash bytes одинаковы во всех SDK/DB/API слоях | P0 | 2^53, 2^64−1, overflow, leading zeros |

См. [04_SMART_CONTRACTS.md](04_SMART_CONTRACTS.md), [06_DELIVERY_AND_RECOVERY.md](06_DELIVERY_AND_RECOVERY.md), [12_TEST_STRATEGY.md](12_TEST_STRATEGY.md).
