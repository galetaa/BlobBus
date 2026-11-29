# BlobBus v1 — обязательные решения реализации

Версия ТЗ: 1.1.0. Дата: 2026-11-28. Этот файл фиксирует общие определения для всех разделов. Это спецификация будущей реализации, а не описание уже работающей системы.

## 1. Нормативная граница

- Реализуется выбранная концепция: проверяемые подписанные события, Ethereum blob/calldata, scheduler с учетом ожидания и конкуренции потоков, независимый reader, надежное локальное потребление и воспроизводимые исследования.
- Профиль первой реализации называется **BB-1**. Это собственный небольшой прикладной профиль с EIP-712 и одним permissionless регистрационным контрактом. Полная совместимость ERC-8180/BAM не заявляется: различия формул подписи и правил nonce исключают неявное смешение версий. BAM используется как проверенный аналог и baseline планировщика; BAM adapter — P2, отдельный ADR и conformance suite. Это конкретизация допустимого минимального профиля из концепции, а не новый криптографический стандарт.
- MVP/P0 означает обязательный функциональный минимум. R1/P1 означает обязательное завершение полного исследовательского релиза по этому ТЗ. P2 — только дальнейшее развитие и не входит в приемку R1. Архив ZIP содержит ТЗ, не код готового продукта.
- Одна выбранная Ethereum-сеть, один реестр, один appId на batch; одна blob на blob-транзакцию; только EOA ECDSA secp256k1; без BLS, ZK, сжатия, оплаты участников, токенов, custom consensus и on-chain business consumer.
- Основной режим consumer — finalized + verified. RPC canonicality доверяется явно выбранному trusted RPC либо собственному EL+CL. «Много RPC» не называется самостоятельным consensus proof.
- Все нормативные параметры фиксируются в versioned configuration; исходные значения ниже — проектные значения, не измеренные характеристики сети.

## 2. Стек и границы

TypeScript strict, Node.js LTS (точная версия закрепляется в проверяемом lock после M0), pnpm workspace, Fastify для HTTP, viem, совместимые c-kzg bindings, Solidity + Foundry, локальная PostgreSQL для publisher/reader/control data с отдельными схемами/ролями, SQLite WAL для demo producer JobDraft/business/outbox и consumer inbox/business data, общая PostgreSQL для workspace/profile/views/notes через server BFF (собственный сервер или Supabase), S3-compatible MinIO для отдельного архива, Next.js + React для UI, Docker Compose, GitHub Actions. Использовать один HTTP framework. Версии и image digests фиксируются на M0; запрещены latest и плавающие зависимости в релизе.

Приложения: publisher, reader, dashboard, demo-producer, demo-consumer, benchmark-runner. Archive adapter — модуль reader/publisher, отдельный archive daemon не требуется. Reader не читает БД publisher. Consumer не пишет в БД reader. UI обращается к BFF/API, не к приватным ключам и БД напрямую.

## 3. Событие и хеширование

EIP-712 domain: `name="BlobBus"`, `version="1"`, `chainId` выбранной сети, `verifyingContract` адрес BlobBusRegistry. Registry адрес одинаков для fallback и агрегаторов. Межсетевой перенос — новое событие. Domain не включает адрес агрегатора.

Точный type string без пробелов:

```text
Event(bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 sequence,bytes32 previousEventId,bytes32 schemaId,uint32 eventType,uint64 createdAtMs,uint8 serviceClass,bytes32 payloadHash)
```

`payloadHash = keccak256(payloadBytes)`. `eventId` равен EIP-712 signing digest данного Event и домена. Подпись — 65 bytes r||s||v, low-s, v=27/28; адрес восстановленного EOA обязан совпасть с producer. Не hash JSON, не SHA3-256, не подпись над подписью. Приватные ключи только в demo signer/producer; publisher их не получает. `createdAtMs` диагностический timestamp, не источник deadline или права подписи.

Lane = `(chainId, registry, appId, producer, producerEpoch, streamId)`. В lane sequence начинается с 1; для sequence=1 previousEventId=bytes32(0), далее равен eventId предыдущего события. Глобального порядка между lane нет. Topic — отображаемое имя streamId; несколько producer могут иметь независимые lane в одном streamId. Первый релиз использует фиксированный manifest разрешенных producer/epochs; онлайн-ротация ключа P2. Операционный перевод на новую эпоху требует остановки, checkpoint и отдельной конфигурации с сохранением истории.

Одинаковый eventId — повтор. Одинаковая позиция `(lane, sequence)` с разными eventId — equivocation. Вторая версия не применяется; обе версии сохраняются, lane блокируется как спорная. Если первая версия уже применена, автоматический rollback внешнего эффекта не обещается.

## 4. Транспортный codec

ABI batch v1:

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

Magic hex: `0x424c4f4242555331`. ABI type tuple order ровно как выше. Decoder обязан bounded-decode и проверить reencode==original; trailing bytes/неканоническая кодировка запрещены. Без сжатия. Max payload=8192 bytes, max records=256, max ABI batchBytes=126972 bytes. Empty payload разрешен только схемой. Empty batch запрещен.

Blob frame = uint32 big-endian длины batchBytes || batchBytes || zero padding до 126976 bytes. Каждый 31-byte фрагмент укладывается в младшие 31 байт 32-byte field element; старший байт=0. 4096 элементов. Реальный blob=131072 bytes. Все padding bytes нулевые. Проверяются реальная длина, canonical padding, поле и контекст. Один blob содержит один целый batch, без сегментов и фрагментации событий.

Calldata передает те же batchBytes без 4-byte blob frame prefix. Для обеих ветвей применяется один decode/verifier. Blob+calldata публикуют одинаковый eventId при повторе. Любая валидность объявленных метаданных проверяется reader.

## 5. Registry

Один контракт BlobBusRegistry, permissionless, без payable, без admin, proxy, токена и business state. Registry не выполняет подписи всех событий или decode полного batch.

```solidity
event BlobBatchPublished(bytes32 indexed appId, bytes32 indexed versionedHash,
 address indexed publisher, uint16 codecVersion, uint32 byteLength, uint32 messageCount, uint8 blobIndex);
event CalldataBatchPublished(bytes32 indexed appId, bytes32 indexed batchHash,
 address indexed publisher, uint16 codecVersion, uint32 byteLength, uint32 messageCount);
function publishBlob(bytes32 appId,uint16 codecVersion,uint32 byteLength,
 uint32 messageCount,uint8 blobIndex) external returns(bytes32 versionedHash);
function publishCalldata(bytes32 appId,uint16 codecVersion,uint32 messageCount,
 bytes calldata batchBytes) external returns(bytes32 batchHash);
```

publishBlob требует blobIndex=0, blobhash(0)!=0, blobhash(1)==0, codec=1, appId!=0, 0<byteLength<=126972, 1<=count<=256. publishCalldata требует тот же предел bytes/count/codec/appId и длину по actual bytes; batchHash=keccak256(batchBytes). Оба только emit; full ABI/Sig проверяет reader. Контракт может регистрировать некорректное содержимое — это не verified message.

Checkpoint — отдельное EIP-712 заявление, не обычное бизнес-событие:

```text
Checkpoint(bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 lastSequence,bytes32 lastEventId,uint64 issuedAtMs)
```

`checkpointId` = typed digest, тот же domain. Registry `publishCheckpoint(Checkpoint cp, bytes signature)` проверяет EOA signature и basic fields; permissionless relayer; emits все cp поля + checkpointId + relayer. Не хранит highest checkpoint и не заставляет включить data. Для пустого lane допускается seq=0,lastId=0; иначе seq>0,lastId!=0. Reader принимает только разрешенного producer/epoch, finalized occurrence и восстановленную hash chain; conflicting checkpoints сохраняются. Полнота заявляется только до конкретного checkpoint и относительно данного producer.

## 6. API conventions

HTTP JSON `/v1`. Все uint64/uint256 через десятичные strings; chainId также string. uint8/uint16/uint32 допустимы integer JSON в диапазоне. bytes lowercase 0x hex; address normalize lowercase; bytes32 ровно 32 bytes; отсутствие null/default вместо обязательного поля. В API envelope содержит protocolVersion=1, chainId, registry, appId и все Event поля кроме payloadHash (вычисляет сервер), плюс payload и signature; expectedEventId optional. Unknown fields rejected на write API.

Bearer API key с scope/app/producers; публичный read только если явно настроен. JWT/OIDC P2. Admin RBAC owner/operator/viewer/benchmark_runner. Producer access не заменяет криптографическую подпись. UI использует httpOnly sameSite session BFF; долговременные producer API keys не сохраняются в localStorage. На локальном demo auth нельзя отключать неявно в production config.

Idempotency event submission: ключом служит вычисленный eventId; optional Idempotency-Key обязан равняться eventId, иначе 409 IDEMPOTENCY_KEY_MISMATCH. Повтор существующего события=200; впервые durable accepted=202. Разное содержание одной lane/sequence=409 SEQUENCE_CONFLICT, audit evidence. Неверная подпись=422 INVALID_SIGNATURE; неподтвержденный предшественник=409 PREDECESSOR_UNKNOWN; oversized=413; rate=429; общий backlog=503; неверный domain=422 DOMAIN_MISMATCH.

Publisher принимает новое событие только если predecessor известен как finalized verified либо находится в непрерывной durable очереди данного publisher; seq=1 genesis исключение. Пробел intake не принимается, producer сохраняет outbox и повторяет. Это не правило reader: reader сохраняет валидных поздних предшественников и out-of-order occurrences. Не измерять end-to-end только от acceptedAt: учитывать отказы и время создания на producer отдельно.

Общий error: `{error:{code,message,requestId,retryable,details}}`; details не содержит ключей/token/raw payload. Cursor — opaque, связан с filters/sort и snapshot; SSE только уведомление, durable consumption через poll/lease/checkpoint.

## 7. Состояния и надежность

Разные сущности имеют разные автоматы. Event verification: UNVERIFIED/VALID/INVALID/CONFLICT; occurrence chain state INCLUDED/FINALIZED/ORPHANED; availability UNKNOWN/AVAILABLE/UNAVAILABLE/CORRUPT; batch STRUCTURE_INVALID/VALID/PARTIALLY_VALID; consumer READY/BLOCKED_GAP/BLOCKED_CONFLICT/APPLIED/RETRY/DLQ. Эти оси нельзя свернуть в один verified flag.

Publisher attempt: PREPARED/SIGNED/SUBMITTING/UNKNOWN/SUBMITTED/INCLUDED/FINALIZED/REVERTED/REPLACED/CANCELLED. Raw signed tx и nonce резервируются durable до eth_sendRawTransaction. UNKNOWN требует reconciliation по сохраненному hash/account nonce; timeout не означает no publish. Replacement использует тот же account nonce и тот же event set; другой payload на тот же nonce запрещен до однозначного разрешения. После crash lease + fencing DB не отменяет уже подписанную/отправленную транзакцию.

Producer business update+outbox в одной БД транзакции. Consumer inbox `(subscriptionId,eventId)` + уникальность `(subscriptionId,lane,sequence)` + business update + contiguous cursor в одной локальной транзакции. Network ACK после commit. ACK только информирует reader, не обеспечивает exactly-once. Внешний HTTP side effect требует idempotency downstream; outbox сам по себе этого не гарантирует.

Chain scanning cursor separate from consumer contiguous sequence. Reader проверяет blockHash/parentHash/receipt status/log address/tx blob hash. Нефинальные данные откатываются с orphaned; финальный конфликт consensus => HALT и ручное расследование. Необратимые demo effects только после finalized+available+valid+contiguous+authorized. Подпись подтверждает происхождение, не истинность работы GPU.

## 8. Scheduler defaults

ServiceClass: 1 urgent D=15000ms; 2 standard D=60000ms; 3 bulk D=300000ms. acceptedAt — server durable timestamp. deadline=acceptedAt+D принятой policyVersion; createdAtMs не применяется. Dispatch=успешный прием RPC; это не inclusion/finality. Все сроки — SLO при заданных предпосылках, не обещание невозможного при перегрузке/нехватке бюджета.

Сохранить per-lane prefix, aggregate fairness per producer (создание stream не увеличивает долю). Urgent selection по ближайшему эффективному deadline (включая deadline потомка, перед которым нужен prefix), weighted DRR remainder по encoded bytes. По умолчанию 20% вместимости резервируется для обычных ожидающих потоков; urgent traffic ограничивается admission tokens; unused reservation используется другими. Quantum=1024 bytes*weight, positive integer weight 1..100, deficit cap=2*126972. Credit учитывается один раз на attempt; rollback pre-submit/reverted компенсируется, timeout требует reconcile.

Tick по admission/head/deadline и не реже 1000ms. guard=2000ms initial; max wait step=1000ms; max prediction horizon=5000ms; min expected savings=0.05; EWMA alpha=0.2. Использовать actual ABI encoded bytes; fee quote по active fork, не maxFee как actual expense. Только текущая/прошлая информация; без oracle/RL. Один blob на tx. Обязательны bounded candidate size и bounded scanned rows.

Цена tx actual = gasUsed*effectiveGasPrice + blobGasUsed*blobGasPrice; для calldata второе=0. Учитывать reverted/duplicate paid tx. EstimateGas и fee caps проверяются до отправки; calldata может оказаться infeasible по network tx gas cap, тогда отмечается причина. Fee quote older than 2 observed heads считается stale и не используется для оптимистичного ожидания. Budget reservation separate from actual debit, integer wei.

## 9. Лимиты и acceptance targets

Project defaults: max queued events=100000; per producer=5000; max payload=8192; max records/batch=256; max batch bytes=126972; max HTTP JSON body=131072; read page default100 max500; SSE hint buffer max1000, disconnect slow clients; delivery lease=30000ms; retry exponential base1s cap60s jitter full; max delivery attempts=10 -> DLQ (не advance contiguous cursor).

Storage receipt success означает committed DB + fsync/WAL согласно выбранному durability режиму. События, подписи, occurrences и application policy history не удаляются автоматически в R1. Raw blobs retain минимум90 days по проектной политике; копии для полного восстановимого диапазона/эксперимента сохраняются до explicit export+operator action. Ethereum protocol retention — отдельное ограничение сети, не эта политика.

NFR ориентиры R1 на явно описанном reference host 4 vCPU/8 GiB RAM/SSD, без RPC latency в admission: 100 accepted events/s, payload<=1024, 20 producers, concurrency32, p95 admission<=250ms в 10-minute local run; scheduler tick p95<=100ms при100000 durable queued, не загрузить все payload в память. Это цели проверки, не измеренные результаты и не обещания chain throughput. RTO demo restart<=60s при исправном DB; crash RPO=0 только для committed local DB в crash модели, не для потери диска. Backup DR RPO<=24h/RTO<=4h как отдельные цели учения.

## 10. Документы и IDs

Нормативные требования имеют уникальные ID REQ-... и единственное определение в профильной главе. P0 — MVP, P1 — полный R1, P2 — будущая работа. Каталог и трассировка приведены в docs/01_REQUIREMENTS.md и docs/21_TRACEABILITY.md. Инварианты и wire bytes задают главы03/04, алгоритм —05, надежность —06, данные —07, публичный HTTP контракт —08. Остальные главы описывают реализацию, безопасность, UX, проверки и эксплуатацию. Разделенные файлы являются исходной спецификацией; BlobBus_TZ_FULL.md — единый снимок для чтения.

## 11. Уточнения после межраздельной сверки

- CANCELLED допускается только до durable SIGNED. Replacement меняет только fees, включая сохранение gasLimit. Одна nonce family может иметь несколько tx hashes; до canonical mined receipt допускается одна неразрешенная family на EOA.
- Next nonce разрешен после canonical mined receipt любого status при доступном бюджете. Nonfinal REVERTED может orphan и снова стать UNKNOWN. Event/service reservations reverted попытки сохраняются до finalized revert, денежная upper reservation любой попытки — до finalized receipt. Nonfinal actual cost provisional; orphan observation не оплаченный canonical расход.
- Reference producer атомарно сохраняет business change, unsigned immutable envelope/digest, lane head и PENDING_SIGNATURE outbox; signer после commit подписывает тот же digest и переводит его в READY_TO_SEND.
- Genuine conflicting signature сохраняется даже если бизнес-схема payload неверна. Invalid signature/domain/unauthorized producer не создают authoritative equivocation. Same digest с иной valid signature остается duplicate. HTTP200 требует существующего admission receipt, а не только forensic content row.
- Bounded canonical ABI с payload8193 либо signature64 — individual INVALID/PARTIALLY_VALID; malformed offsets/общий cap/context/count/length — whole STRUCTURE_INVALID. Raw forensic storage не теряет такие records.
- Reader поддерживает direct tx to Registry. Internal calls дают UNSUPPORTED_INTERNAL_CALL; trace API не входит в R1.
- schemaId=Keccak exact version-controlled UTF-8 schema bytes, LF+final LF/no BOM. Manifest также хранит SHA256 файла. Portable laneId задан ABI hash в03.
- Checkpoint states: OBSERVED/FINALIZED_UNRESOLVED/SATISFIED/CONFLICT/ORPHANED. SATISFIED требует каждого event prefix authorized/VALID/AVAILABLE с canonical FINALIZED occurrence. Минимальный checkpoint ABI/hash/signature контракт сразу P0 (immutable registry); relay/reader completeness P1. Independent reader restore уже P0.
- Event lists/details metadata-only. Payload и signatures выдаются explicit /content с payload:read; delivery consumer имеет scoped payload permission. ACK body содержит leaseToken/localCommitId, event/position определяет server deliveryId. Lease renewal и cursor SKIP не входят в R1.
- Scheduler normal DRR credit и urgent EDF service учитываются раздельно. Empty selection имеет progress-only CAS, WAIT не создает double-credit; перед WAIT проверяется indexed global earliest deadline. Точная causal predictor formula и округление заданы в05.

Все команды и интерфейсы в архиве являются требованиями к будущей реализации. Подготовка этого ТЗ не означает выполненную разработку, деплой, программные приемочные тесты или подтвержденный процент экономии.

## Адаптация к курсовой работе в версии 1.1.0

Полный исходный R1 сохраняется; все его258 REQ-ID присутствуют в актуальном каталоге. Добавлены обязательные P1 прикладные и учебные требования, не меняющие BB-1 wire/domain/ABI. Исходные256-bit identifiers, schema bytes и reference vectors не перегенерируются ради оформления.

- Локальная ключевая сущность JobDraft хранится в той же SQLite, что producer business/outbox. Полный UI CRUD действует только для DRAFT; DELETE физически удаляет mutable строку, а audit/receipt сохраняет факт операции. Publish атомарно создаёт business/outbox, lane head, PUBLISHED snapshot и command receipt. Подписанные данные, occurrences, inbox и история не удаляются ради CRUD.
- Реальная общая PostgreSQL хранит workspace/profile/saved views/event notes в отдельной схеме и с отдельными ролями. BFF выполняет SQL по проверенному TLS с минимальными grants/RLS; browser не получает DSN. Сервер и БД могут находиться на машине A, клиент — на машине B: это допустимый двухмашинный стенд по уточнению владельца от 29.11.2026 (§24.1). Hosted provider и третий хост не обязательны. Cloud metadata не устанавливает validity/finality/cursor и не требуется core pipeline. Cross-device persistence — обязательный сценарий course-demo.
- Интерфейс сохраняет потоки/политики, Explorer/recovery и полноценный Benchmark Lab, дополняется самостоятельными jobs/detail/workspace/users routes. Три работающих экрана — нижняя учебная граница; modal, disabled shell и screenshot не заменяют реализацию.
- Регистрация остаётся owner-provisioned: показать owner создание account, первый login, смену пароля и cloud profile provisioning; public signup не добавляется. Полная процедура и ошибки являются частью инструкции.
- Полный технический выпуск проходит G0–G8; учебный комплект проходит C0–C5 по главе22. Отчёт/презентация/доказательства обязательны поставке курсовой, фактическая сдача/оценка подтверждаются отдельно. Нельзя объявлять R1 или защиту выполненными по готовности ТЗ.
- Минимум две UML-диаграммы class и sequence с пояснениями заданы приложениемE. Отчёт состоит из9 элементов и оформляется по главе23. Все описанные пользовательские шаги сопровождаются реальными screenshots реализованного release.
- Обученный AI analyst — отдельное необязательное P2 направление. EWMA/EDF/DRR не являются такой интеграцией, AI-бонус не отменяет обязательные критерии.

Канонические дополнения: [22_COURSEWORK_ALIGNMENT](docs/22_COURSEWORK_ALIGNMENT.md), [23_REPORT_AND_DEFENSE](docs/23_REPORT_AND_DEFENSE.md), [24_LOCAL_CRUD_AND_CLOUD](docs/24_LOCAL_CRUD_AND_CLOUD.md), [AGENTS.md](AGENTS.md). При расхождении количества требований актуален пересобранный каталог01; числом258 обозначается сохранённая исходная редакция.
