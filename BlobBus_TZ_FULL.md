# BlobBus — полное техническое задание

**Версия 1.1.0 · 28 ноября 2026**

Полный инженерный и учебный scope. Это единый снимок модульных требований будущей реализации, не готовое приложение или отчёт выполненных испытаний.

## Навигация

- [BlobBus v1 — обязательные решения реализации](#chapter-00)
- [История изменений BlobBus ТЗ](#chapter-01)
- [00. Назначение, границы и критерий результата](#chapter-02)
- [01. Каталог требований и правила чтения](#chapter-03)
- [02. Архитектура и границы компонентов](#chapter-04)
- [03. Прикладной протокол BB-1](#chapter-05)
- [04. Контракт регистрации и интеграция с Ethereum](#chapter-06)
- [05. Scheduler: точный алгоритм и экономическая модель](#chapter-07)
- [06. Доставка, повторы, восстановление и полнота](#chapter-08)
- [07. Модель данных, транзакции и миграции](#chapter-09)
- [08. HTTP API, DTO, ошибки и административные операции](#chapter-10)
- [09. Сервисы, worker interfaces и SDK](#chapter-11)
- [10. Безопасность и модель доверия](#chapter-12)
- [11. Интерфейс управления и исследования](#chapter-13)
- [12. Стратегия тестирования и проверка надежности](#chapter-14)
- [13. Исследовательские эксперименты и воспроизводимость](#chapter-15)
- [14. Разработка, окружения, выпуск и эксплуатация](#chapter-16)
- [15. Runbooks: диагностика и восстановление](#chapter-17)
- [16. Приемка, доказательства готовности и выпуск](#chapter-18)
- [17. Процесс разработки от подготовки до передачи](#chapter-19)
- [18. Декомпозиция на задачи реализации](#chapter-20)
- [19. Реестр архитектурных решений](#chapter-21)
- [20. Источники, заимствования и границы утверждений](#chapter-22)
- [21. Матрица трассируемости](#chapter-23)
- [22. Адаптация к критериям курсовой работы ГУАП](#chapter-24)
- [23. Пояснительная записка, материалы и проведение защиты](#chapter-25)
- [24. Прикладной контур: задания, локальный CRUD и облачное рабочее пространство](#chapter-26)
- [Основная ветка BlobBus: реализация, проверка и оставшиеся условия R1](#chapter-27)
- [R1: исследовательская реализация, результаты и границы доказательств](#chapter-28)
- [Приложение A. Термины и инварианты](#chapter-29)
- [Приложение B. Словарь конфигурации и исходные значения](#chapter-30)
- [Приложение C. Reference vectors для BB-1](#chapter-31)
- [Приложение D. Проверка комплекта ТЗ](#chapter-32)
- [Приложение E. UML-модели прикладного контура](#chapter-33)
- [Приложение F. Доказательства выполнения курсовой и рабочие чек-листы](#chapter-34)

---

<a id="chapter-00"></a>

# BlobBus v1 — обязательные решения реализации

*Модульный источник: [SPEC_BASELINE.md](SPEC_BASELINE.md).*


Версия ТЗ: 1.1.0. Дата: 2026-11-28. Этот файл фиксирует общие определения для всех разделов. Это спецификация будущей реализации, а не описание уже работающей системы.

## 1. Нормативная граница

- Реализуется выбранная концепция: проверяемые подписанные события, Ethereum blob/calldata, scheduler с учетом ожидания и конкуренции потоков, независимый reader, надежное локальное потребление и воспроизводимые исследования.
- Профиль первой реализации называется **BB-1**. Это собственный небольшой прикладной профиль с EIP-712 и одним permissionless регистрационным контрактом. Полная совместимость ERC-8180/BAM не заявляется: различия формул подписи и правил nonce исключают неявное смешение версий. BAM используется как проверенный аналог и baseline планировщика; BAM adapter — P2, отдельный ADR и conformance suite. Это конкретизация допустимого минимального профиля из концепции, а не новый криптографический стандарт.
- MVP/P0 означает обязательный функциональный минимум. R1/P1 означает обязательное завершение полного исследовательского релиза по этому ТЗ. P2 — только дальнейшее развитие и не входит в приемку R1. Архив ZIP содержит ТЗ, не код готового продукта.
- Одна выбранная Ethereum-сеть, один реестр, один appId на batch; одна blob на blob-транзакцию; только EOA ECDSA secp256k1; без BLS, ZK, сжатия, оплаты участников, токенов, custom consensus и on-chain business consumer.
- Основной режим consumer — finalized + verified. RPC canonicality доверяется явно выбранному trusted RPC либо собственному EL+CL. «Много RPC» не называется самостоятельным consensus proof.
- Все нормативные параметры фиксируются в versioned configuration; исходные значения ниже — проектные значения, не измеренные характеристики сети.

## 2. Стек и границы

TypeScript strict, Node.js LTS (точная версия закрепляется в проверяемом lock после M0), pnpm workspace, Fastify для HTTP, viem, совместимые c-kzg bindings, Solidity + Foundry, локальная PostgreSQL для publisher/reader/control data с отдельными схемами/ролями, SQLite WAL для demo producer JobDraft/business/outbox и consumer inbox/business data, удалённая Supabase PostgreSQL для workspace/profile/views/notes через server BFF, S3-compatible MinIO для отдельного архива, Next.js + React для UI, Docker Compose, GitHub Actions. Использовать один HTTP framework. Версии и image digests фиксируются на M0; запрещены latest и плавающие зависимости в релизе.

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
- Отдельная реальная удалённая Supabase PostgreSQL хранит workspace/profile/saved views/event notes. BFF выполняет SQL по проверенному TLS с минимальными grants/RLS; browser не получает DSN. Cloud metadata не устанавливает validity/finality/cursor и не требуется core pipeline. Cross-device persistence — обязательный сценарий course-demo.
- Интерфейс сохраняет потоки/политики, Explorer/recovery и полноценный Benchmark Lab, дополняется самостоятельными jobs/detail/workspace/users routes. Три работающих экрана — нижняя учебная граница; modal, disabled shell и screenshot не заменяют реализацию.
- Регистрация остаётся owner-provisioned: показать owner создание account, первый login, смену пароля и cloud profile provisioning; public signup не добавляется. Полная процедура и ошибки являются частью инструкции.
- Полный технический выпуск проходит G0–G8; учебный комплект проходит C0–C5 по главе22. Отчёт/презентация/доказательства обязательны поставке курсовой, фактическая сдача/оценка подтверждаются отдельно. Нельзя объявлять R1 или защиту выполненными по готовности ТЗ.
- Минимум две UML-диаграммы class и sequence с пояснениями заданы приложениемE. Отчёт состоит из9 элементов и оформляется по главе23. Все описанные пользовательские шаги сопровождаются реальными screenshots реализованного release.
- Обученный AI analyst — отдельное необязательное P2 направление. EWMA/EDF/DRR не являются такой интеграцией, AI-бонус не отменяет обязательные критерии.

Канонические дополнения: [22_COURSEWORK_ALIGNMENT](docs/22_COURSEWORK_ALIGNMENT.md), [23_REPORT_AND_DEFENSE](docs/23_REPORT_AND_DEFENSE.md), [24_LOCAL_CRUD_AND_CLOUD](docs/24_LOCAL_CRUD_AND_CLOUD.md), `AGENTS.md`. При расхождении количества требований актуален пересобранный каталог01; числом258 обозначается сохранённая исходная редакция.


---

<a id="chapter-01"></a>

# История изменений BlobBus ТЗ

*Модульный источник: [CHANGELOG.md](CHANGELOG.md).*


## 02.12.2026 — восстановление main и запуск локального стенда

В основную ветку восстановлена полная история из multipart Git bundle. Встроенный локальный профиль получил фоновый запуск, отдельное хранилище, чистый старт с восемью черновиками, возобновление после остановки и восстановление управляющего канала на Linux. Панель доступна одновременно через localhost и Tailscale на выбранном порту. [Сравнение веток и проверка пользовательского цикла](infra/evidence/main-integration-2026-12-02/README.md)

## 30.11.2026 — продолжение полного R1 в main

Сохранён курсовой выпуск `4f5266f`; основная ветка включает его прикладной интерфейс и первоначальную настройку администратора. Новая работа закрывает обнаруженные пробелы полного плана: producer-level SQL discovery/DRR, urgent quotas после restart, общий production comparator path и возобновляемую training/held-out кампанию; operator replacement, Reader rescan/GAP/rebuild, полный encrypted backup и проверку подписанных локальных историй; защищённые metrics/traces/alerts и `demo:run`.

Выполнена native репетиция обновления с настоящими историческими и текущими HTTP/dispatch процессами, сохранением UNKNOWN/nonce/bytes, compatible restore, отказом старой версии на новой схеме и guarded reconciliation/resume. Цепочка UNKNOWN → authenticated metrics → CLI action → resolved проверена целиком. Source dependencies обновлены по фактическому security scan; pinned images сохраняют блокирующие findings и не объявлены квалифицированными.

Свежие локальные сборка/types/lint, 201 Node и 30 Python unit tests, 50 integration tests, шесть browser suites и отдельная 11-step operator/recovery серия прошли. Выполнены полный scheduler diagnostic 100000/600 и десятиминутный intake, сохранён точный runtime cutoff и отдельная последующая защита logging sink. Исследовательские v4 срезы25/25 и49/49 independently replayed; финансовый результат остаётся UNRESOLVED. Полные G6/G7 и R1 ACCEPT не выданы за завершённые.

[Изменения, доказательства и оставшиеся условия](docs/MAIN_IMPLEMENTATION_2026-11-30.md) · [Реестр88задач](R1_STATUS.md)

## 29.11.2026 — метод BlobBus в приложении и исправления аудита

В курсовой ветке главный пользовательский путь начинается с метода: порядок lane, EDF/DRR по производителям, причинный cost-wait, выбор транспорта и независимая доставка. Сохранённые B0–B7 результаты сравниваются с явными охватом, сроками и расходами. Неполные результаты и отрицательный эффект не скрываются.

Добавлены отдельная версия исполняемых W6/W7 и полный каталог ablation/sensitivity, асинхронный research BFF/worker, UI и независимый replay. Сетевые LOCAL_EL_CL/TESTNET используют production B7, live preflight, ограниченный payer, durable команды и canonical receipt accounting. Модель и сеть не смешиваются; consumer application сетевой runner не измеряет.

Исправлены compatibility gate cloud schema и replay после DELETE; добавлены предупреждение о несохранённой policy, безопасная диагностика, постоянный контекст сети и stale/last-sync. Подтверждённый владельцем стенд A=server+PostgreSQL, B=client отражён в текущих требованиях. Исходный frozen protocol и опубликованные результаты сохранены. Нормативные G6/G7 не считаются завершёнными по локальным smoke/regression проверкам. [Подробности и проверка](coursework/CODE_UPDATE_2026-11-29.md)

## Данные Benchmark Lab в переносимой сборке

Для BB-052, BB-063 и BB-069 сборщик включает закреплённые исследовательские входы, необходимые для открытия контрольных прогонов, подготовки новых симуляций и экспорта. Проверка из чистой сборки сверяет калибровку, открывает каждый контрольный прогон и повторяет два ZIP-экспорта. [Состав и проверка выпуска](scripts/release/README.md)

Кандидат `18224cb` прошёл установку из передаваемого архива и пять наборов проверок. В Chromium проверены черновики и операции Benchmark Lab, в PostgreSQL и SQLite — поведение publisher и consumer при сбоях. [Архив и результаты](infra/evidence/release-electra-18224cb/README.md)

## Подготовка и подписание BLOB-транзакции

Publisher сохраняет versioned hash при резервировании. Перед подписью он перечитывает пакет из PostgreSQL, проверяет подписи событий в пуле, строит и проверяет KZG proof. При ошибке KZG до первой подписи события, nonce и денежный резерв освобождаются. Для ранее подписанной семьи резерв сохраняется. На четырёх BLOB-пакетах медиана времени от выбора до сохранения подписанных байтов уменьшилась с 441,9 до 287,0 мс на tmpfs. [Сопоставимые пакеты, ограничения и команды повтора](infra/evidence/scheduler-full-tick/README.md#от-выбора-пакета-до-сохранения-подписанной-транзакции)

## Проверка подписей publisher и наблюдаемых комиссий

Для BB-058 потоки publisher используют libsecp256k1 WebAssembly. В серии из 120 002 проверок обе реализации восстановления адреса дали ожидаемые результаты. На 100 000 принятых событиях p95 полного такта уменьшился с 204,03 до 158,45 мс на tmpfs. Порог T-NFR-002 составляет 100 мс. Команда `pnpm test:nfr` запускает нагрузочные проверки приёма и планировщика. [Измерения и границы применимости](infra/evidence/scheduler-full-tick/README.md)

Для BB-061/062 по 10 000 синтетических сценариев дважды проверили доступ восьми политик к истории комиссий. В обеих сериях все решения на наблюдаемом префиксе совпали. Короткая серия входит в `pnpm test:property` и CI. [Сценарий и результаты](infra/evidence/qa-properties/README.md)

## Измерение HTTP-приёма, полного такта и свойств BB-1

Для BB-058 и REQ-NFR-001/002 нагрузочные стенды записывают запланированное и фактическое время отправки HTTP-запросов, обращения к таблицам и индексам при выборе очереди и время до commit резервирования. Запрос следующего события в lane использует подготовленный SQL на каждом соединении. На очереди из 100 000 принятых событий p95 полного такта составил 204,0 мс при пороге 100 мс. [Нагрузочные измерения](infra/evidence/scheduler-full-tick/README.md) · [Профиль HTTP-приёма](infra/evidence/admission-performance.md)

Для REQ-TEST-003 добавлены воспроизводимые серии по времени для BB-1 decoder, API parser и SQLite consumer. CI запускает короткие серии по числу входов и сохраняет отчёты с seed. [Кампания проверки свойств](infra/evidence/qa-properties/README.md)

Для T-SCH-003 сравниваются решения планировщика при одинаковых объёмах записей по producer с распределением по 1 и 2–100 streams. Для T-REL-016 проверены недоступность PostgreSQL, нехватка страниц SQLite и ошибка fsync при записи WAL. Потоки проверки подписи получают группы записей по мере вычисления digest. Результаты повторов, покомпонентное время и исходы ошибок доступны в материалах квалификации. [Свойства планировщика](infra/evidence/qa-properties/README.md) · [Хранилища и восстановление](infra/evidence/service-restart.md)

## Обработчик бизнес-событий через Consumer SDK

Для BB-038 и REQ-SDK-016 приложение регистрирует свою проекцию и версию обработчика. SDK ожидает завершения handler внутри локальной транзакции. При повторной доставке SQLite возвращает прежний localCommitId. [Пример и порядок миграции](apps/demo-consumer/README.md#подключение-прикладного-обработчика)

## Команды оператора для повторной доставки

Добавлены диагностика отдельной доставки, предварительная проверка и повтор с ожидаемым поколением. CLI использует сессию оператора и позволяет прочитать сохранённую квитанцию. [Порядок восстановления RB-12](docs/15_RUNBOOKS.md#rb-12-retry-и-dlq-consumer)

## Повтор доставки из DLQ

После исправления обработчика оператор может повторно выдать исходное событие. Reader сохраняет причину, прежнее и новое поколение. При потере ответа команда восстанавливается после перезагрузки вкладки. [Проверка одного бизнес-эффекта после потери ACK](infra/evidence/event-content/README.md#повтор-доставки-после-потери-ack)

## Диагностика доставок, исчерпавших попытки

Оператор открывает DLQ конкретной подписки и видит позицию события, число попыток и причину отказа. Список поддерживает фильтр по потоку и страницы одного снимка. [Проверка BB-037/050](infra/evidence/event-content/README.md#доставки-в-dlq)

## Рабочая пояснительная записка

Для BB-083…085 подготовлены редактируемая записка и PDF. В них собраны локальный CRUD, четыре UML-диаграммы, восстановление blob на частной сети и сравнение политик пакетирования. Контрольные суммы, источники рисунков и открытые условия учебной приёмки приведены в [каталоге записки](coursework/report/README.md).

## Карантин повреждённых данных reader

Повреждённый blob, манифест архива или calldata с несовпадающим хешем получает идентификатор карантина. Каждое наблюдение сохраняет собственную причину и криптографические данные для расследования. Оператор видит идентификатор и SHA-256 в карточке публикации. [Проверки RB-05](infra/evidence/event-content/README.md#карантин-повреждённых-данных)

## Повторное получение публикации по команде оператора

В карточке недоступной или повреждённой публикации оператор выбирает источник и указывает причину повторного получения. Reader сохраняет прежние наблюдения и связывает новый результат с квитанцией команды. После перезагрузки вкладки оператор может проверить команду по исходному ключу. [REQ-API-015 и REQ-UI-008](infra/evidence/event-content/README.md#повторное-получение)

## Проверка публикаций независимым reader

Из карточки события или контрольной точки можно открыть конкретное включение в цепочку. Раздел «Архив и получение данных» показывает проблемы с получением blob и записью архивной копии. Для каждой доступной записи смешанного пакета виден отдельный результат проверки. [Проверки BB-032/033/036/050](infra/evidence/event-content/README.md#диагностика-публикации)

## Сверка отдельной отправки

В разделе «Отправки» оператор проверяет сохранённые хеши выбранной попытки и получает квитанцию операции. Карточки попытки и пакета показывают состав записей, резерв, канонический receipt и финализированный расход. [Сценарии BB-050 и REQ-UI-008](infra/evidence/policy-editor/README.md#сверка-отправки)

## Управление приёмом и отправкой

Оператор может раздельно приостановить приём событий и отправку в сеть. Отправитель продолжает сверять открытые транзакции и учитывает подтверждённые списания. Возобновление использует актуальную ревизию и проверку сети, счёта и nonce. [Проверки REQ-UI-007 и REQ-API-015](infra/evidence/policy-editor/README.md#пауза-и-возобновление)

## Бюджет и пределы комиссий

В редакторе BB-051 оператор задаёт бюджет и комиссии основного счёта отправителя. Предпросмотр учитывает действующие обязательства. При активации новая версия ограничивает последующие резервы, а финализированные расходы сохраняются в журнале. [Проверка денежных лимитов](infra/evidence/policy-editor/README.md#денежные-лимиты)

## Безопасная проверка отправки

Оператор может запросить один цикл отправки с действующей ревизией управления. Проверка сохраняет ограничения бюджета, nonce и выбора событий. Интерфейс восстанавливает результат после перезагрузки и показывает причину блокировки. [Проверки BB-051](infra/evidence/policy-editor/README.md#проверка-отправки)

## Версии политики publisher

BB-051 добавляет редактор сроков и квот с проверкой очереди, неизменяемыми версиями и восстановлением команды после потери ответа. Publisher применяет действующую версию при новом admission и выборе плана отправки. Первоначальная квитанция сохраняет свой дедлайн. [Результаты проверки](infra/evidence/policy-editor/README.md)

## Уведомления об изменениях в Explorer

Publisher и reader открывают поток уведомлений для авторизованного приложения. Карточки события, lane и checkpoint перечитывают данные через BFF при изменении или разрыве связи. Для старых исследовательских прогонов экспорт восстанавливает исходный lockfile по SHA-256 из манифеста. [Проверка потока и восстановления](infra/evidence/event-content/README.md#уведомления-и-восстановление)

## Каталог lane в Explorer

Reader и Explorer показывают доступные lane с постраничным просмотром и фильтрами по потоку, производителю, эпохе и состоянию. Из списка доступны история событий и свежая оценка непрерывных позиций. [Проверка снимков и предела в 100 000 строк](infra/evidence/event-content/README.md#каталог-lane)

## Пропуски и конфликты lane в Explorer

Карточка lane для BB-036/050 показывает непрерывные позиции reader, первый пропуск и доступные версии спорного события. В ней отдельно видны подтверждённая граница checkpoint и ACK разрешённых подписок. [Сценарий реорганизации и конфликта](infra/evidence/event-content/README.md#пропуски-и-конфликты-lane)

## Поиск событий по данным независимого reader

Для BB-036/050 Explorer поддерживает поиск по потоку, производителю, диапазону sequence, состоянию проверки и данным включения. Страница и количество результатов учитывают текущие права чтения. Несколько включений одного eventId отображаются в одной строке. [Проверки и воспроизведение](infra/evidence/event-content/README.md#каталог-событий)

## Страницы подписей и включений

Для BB-036/050 reader и Explorer поддерживают постраничный просмотр свидетельств события. Список сохраняет исходные статусы при изменении данных, проверяет права при продолжении и поддерживает выбор подписи за пределами первых 20 записей. [Проверка границ и конкурентных запросов](infra/evidence/event-content/README.md#снимки-списков)

## Содержимое события в панели

Для BB-049/050 карточка события показывает сохранённый payload и выбранную подпись по явному запросу. Скачивание исходных байтов повторно проверяет полномочия. [Браузерная проверка](infra/evidence/event-content/README.md)

## Отложенные сравнения W1

Для BB-065 выполнены парные прогоны семи ранее обученных ячеек W1. Для каждой сохранены общие входы восьми политик, сырые журналы, результаты независимого повтора и интервалы различий по 20 seed. [Отчёт исследования](infra/evidence/benchmark-heldout/REPORT.md)

## Обслуживание производителей в симуляциях

Для BB-063/065 добавлен отчёт по 60-секундным окнам с учётом непрерывной доступности очереди, весов производителей и момента финальности. Сохранён перегруженный прогон W5 с раздельным учётом EDF и обычного резерва. [Данные и воспроизведение](infra/evidence/benchmark-fairness-windows/README.md)

## Отчёты Benchmark Lab

BB-052/063 подключают семь проверенных симуляций к панели управления. Список, сравнение политик, импорт владельцем и скачивание агрегатов проверены через BFF и Chromium. Миграция control 013 сохраняет отчёт и квитанцию в локальной БД. [Раздел Benchmark Lab](apps/dashboard/README.md#benchmark-lab)

## Обучающая сетка планировщика

BB-065 поддерживает исходные 26 конфигураций на общем входе, повтор каждой конфигурации и выбор параметров по пяти обучающим seed. Кампания возобновляется по ячейкам. Журналы и причины сохранения штатных настроек доступны для независимой проверки. [Обучающие прогоны](apps/benchmark-runner/README.md#обучающая-сетка-и-выбор-параметров)

## Парные симуляции планировщика

Для BB-061/062 runner исполняет подписанную нагрузку через admission, выбор пакета, включение в блок и финальность. Проверка воспроизводит точные журналы и сверяет денежный учёт. Для этапа BB-065 сохранены W1 и W4 и парное сравнение пяти обучающих seed W1 со штатными настройками. [Протокол, команды и результаты](apps/benchmark-runner/README.md#парное-исполнение-w1w5)

## Восстановление локальных БД

Для BB-056 добавлены зашифрованные снимки SQLite и трёх PostgreSQL-схем, восстановление в отдельный каталог и проверка данных и прав до публикации копии. Сценарии отказа входят в CI. [Операторская инструкция](infra/recovery/README.md)

## Рабочее дерево · 28 ноября 2026

Добавлены вход и отзыв сессий BFF, управление аккаунтами владельцем, локальный CRUD через Chromium и чтение метаданных независимого reader. Сохранены снимки, receipt и результаты применения задания в двух отдельных consumer SQLite. [Доказательства](infra/evidence/dashboard.md)

Архивные workers publisher и reader прошли проверку на MinIO. Reader восстановил 60 событий из архива при ответе 410 от CL и отклонил повреждённую версию blob. Для local CRUD сохранены результаты перезапуска процесса producer и 17 снимков одного браузерного прогона. [Восстановление из архива](infra/evidence/a8-archive.md) · [Приёмка local CRUD](coursework/evidence/local-crud-acceptance.json)

## 1.1.0 — 28 ноября 2026

**Цель редакции:** адаптировать полное техническое задание к предоставленным критериям курсовой ГУАП и подготовить самостоятельные инструкции разработчикам. Это редакция спецификации, не релиз работающего приложения.

### Сохранённый объём

Сохранены все258 исходных требований P0/P1 и их приоритеты, все101 исходных тестовых сценариев, задачиBB-001–070, engineering gates G0–G8, восемь benchmark presets, полный scheduler/checkpoints/recovery и security/DevOps. Protocol BB-1, EIP-712 domain/types, ABI, лимиты и reference vectors не изменены; протокольная версия остаётся1. Отсутствует обещание готовности полного проекта к1декабря или заранее полученных баллов.

### Добавленные требования и проектирование

- Local SQLite JobDraft: настоящий UI CRUD, физический DELETE неопубликованного черновика, revision/idempotency/quota, уникальность в управляемом local catalog, атомарный publish в business/outbox/lane/receipt.
- Гранулярные jobGrants для local users и полный owner-provisioned account lifecycle в интерфейсе/инструкции.
- Реальная remote Supabase PostgreSQL: workspace/membership/profile/shared views/event notes, server BFF/TLS/RLS, context isolation, sanitized receipts, CAS и наблюдение изменений со второго устройства.
- Cloud provisioning/backup/restore/outage, отдельные server roles, безопасное поведение при неизвестном commit. Cloud не становится источником истины для chain state.
- Расширенный UI с Jobs/Workspace/Users при сохранении исходных разделов и полноценного Benchmark Lab; design tokens и responsive evidence.
- Две группы новых функциональных требованийAPP/CLOUD и20учебных требованийCOURSE; отдельные проверки APP/CLOUD/COURSE и задачиBB-071–088.
- Главы22–24:12критериев с точными страницамиPDF, весь процесс отчёта/защиты и прикладной local/cloud контракт.
- Формальные UML class/sequence в приложенииE; реестр evidence/45screenshot steps вF. Это проектные диаграммы и план будущих доказательств, не фотографии уже работающей системы.
- Точные правила официального титула, девяти элементов отчёта, автоматического содержания, Times New Roman/полей/подписей/источников, code appendix и live demo.
- Самостоятельный AGENTS.md для всего жизненного цикла, включён также в корень архива.
- Необязательный P2 AI analyst вынесен вBB-209; EWMA/EDF/DRR не переименованы в обученныйAI.

### Согласование существующих глав

Изменены scope/baseline/architecture/data/API/services/security/UI/DevOps/runbooks/acceptance/plan/backlog/ADR/sources/configuration. Убрано ограничение «ровно три» как верхний предел UI; факт регистрации у owner отделён от отсутствующего public signup. Дополнены user DTO/grants и traceability; локальная и облачная БД имеют отдельные roles/migrations/receipts. Engineering G0–G8 сохранены; C0–C5 описывают учебную подготовку и фактическую сдачу отдельно.

При выпуске v1.1 пересобраны README, каталог01, матрица21, единый BlobBus_TZ_FULL.md, отчёт проверкиD и MANIFEST. Их числа получены проверкой исходных деклараций, не ручной оценкой. Архив не включает фиктивный исходный код приложения, filled report, deployed адреса, успешные test runs, screenshots или grade.

## 1.0.0 — 28 ноября 2026

Первое полное инженерное ТЗ выбранной концепции BlobBus:22главы, четыре приложения,258нормативных требований,101сценарий тестирования,70основных задач и8P2направлений. Точное состояние предыдущей редакции сохранено отдельно; v1.1 расширяет его под учебные критерии.

## Ход реализации 28 ноября 2026

- Появились SQLite consumer, HTTP-клиент доставки и атомарное применение GPU-событий с повтором ACK. Зафиксированы векторы BB-039 и результаты двух независимых восстановлений в приватном Electra devnet. [Приёмочный сценарий A2](infra/evidence/a2-consumer.md)
- Reader индексирует действительную ABI сигнатуру CheckpointPublished и восстанавливает ранее пропущенный диапазон. Оценка checkpoint учитывает подлинные противоречия и ограничена подписанной позицией. [Запуск и модель состояний](apps/reader/README.md)
- В demo-producer появился приватный каталог JobDraft с SQLite-миграцией, атомарной публикацией, проверкой актуальных прав из control PostgreSQL и клиентом для BFF. [Запуск](apps/demo-producer/README.md)
- Принят сценарий A3 на приватном Electra devnet с двумя независимо профинансированными publisher. Reader подтвердил 120 финализированных включений, consumer сохранил 60 применений. [Исполнение и расходы](infra/evidence/a3-calldata.md)


---

<a id="chapter-02"></a>

# 00. Назначение, границы и критерий результата

*Модульный источник: [docs/00_SCOPE.md](docs/00_SCOPE.md).*


Версия: **1.1.0**, дата: **28 ноября 2026**. Документ задает будущую реализацию; наличие требования не означает, что функция уже разработана или испытана. Термины «обязан», «должен», «запрещено» нормативные. «Рекомендуется» допускает мотивированное отклонение через ADR. Все параметры по умолчанию являются проектными решениями.

## 1. Название и предмет разработки

**BlobBus — система проверяемого обмена подписанными событиями с адаптивным пакетированием в Ethereum и восстановлением независимых потребителей.** Исследовательская тема: «Проектирование и исследование системы криптографически проверяемого обмена событиями с адаптивным пакетированием и контролем задержки публикации в Ethereum».

Система получает уже подписанные события от нескольких производителей, сохраняет их до подтвержденной публикации, формирует пакеты, выбирает blob либо calldata и регистрирует публикацию в одном контракте. Независимый reader восстанавливает байты, проверяет связь с транзакцией, подписи и последовательности. Потребитель применяет события к локальному состоянию с защитой от повторов. Архив сохраняет данные для повторной проверки после истечения доступности у сетевых узлов.

Предмет собственной разработки и исследования — конкретная политика выбора момента, состава и транспорта публикации при наличии разных сроков ожидания, размеров сообщений, ограниченного бюджета и конкурирующих производителей. Криптографические примитивы, Ethereum blobs, транзакционные outbox/inbox и базовые политики пакетирования заимствуются из существующих подходов. Источники и границы заимствований перечислены в [20_SOURCES.md](docs/20_SOURCES.md).

## 2. Пользователи и задачи

| Роль | Задача | Проверяемый результат |
|---|---|---|
| Разработчик producer | Включить публикацию в бизнес-транзакцию | После crash зафиксированное событие остается в outbox и не получает новую идентичность |
| Оператор publisher | Обслуживать нескольких участников при ограниченных ресурсах | Очередь, расходы, отказы и пропуски срока видны; перегрузка не скрывается |
| Разработчик consumer | Восстановить поток и безопасно применить изменения | Повтор транзакции или пакета не повторяет локальный эффект |
| Независимый проверяющий | Проверить происхождение и историю без БД publisher | Reader с пустой БД получает тот же набор проверенных событий из chain и archive |
| Исследователь | Сравнить планировщик с сильными базовыми политиками | Исходные traces, конфигурации, seeds, расходы и методы расчета доступны для повторения |

### Демонстрационный сценарий

Несколько учебных GPU-исполнителей публикуют `JobCreated`, `JobStarted`, `JobCompleted`, `JobFailed`. Потребитель строит локальную проекцию заданий. События подтверждают, **какой разрешенный ключ подписал конкретные байты**, и когда эти байты были зарегистрированы в принятой истории цепи. Они не доказывают правильность вычислений, наличие физического GPU, правдивость результата или право на платеж. Задания синтетические; реальные персональные данные и производственные секреты в demo не используются.

У разных producer нет единого total order. Переходы состояния одного задания разрешаются в его lane; межорганизационная бизнес-координация и споры о фактах не входят в BB-1.

## 3. Профиль BB-1 и совместимость

R1 реализует один собственный прикладной профиль **BB-1**, полностью заданный этим ТЗ. Внешние интерфейсы ERC-8180 и реализация BAM используются как аналоги. Пакет BB-1 не объявляется совместимым с BAM по wire format, подписи, nonce или правилам reader. Адаптер выделяется в P2: перед его разработкой нужен ADR с точной редакцией стандарта, commit реализации, таблицей преобразования и conformance suite.

Первая версия содержит один регистрационный контракт, EIP-712/ECDSA EOA, один appId в batch, один blob в blob-транзакции и общий ABI codec для обоих транспортов. Конкретные chainId, адрес контракта, RPC, active fork и версии библиотек фиксируются после обязательного технического этапа M0. Это параметры развертывания, а не незавершенные продуктовые решения.

## 4. Состав поставки

| Компонент | Обязательная поставка R1 |
|---|---|
| Протокол | Версионированные типы, codec, EIP-712, события контракта, эталонные fixtures, conformance tests |
| Контракт | Исходники, Foundry tests, ABI, build metadata, deployment manifest, воспроизводимая сборка |
| Producer SDK | Создание и подпись, атомарный outbox example, retries, проверка domain, direct fallback |
| Publisher | Durable intake, очереди, scheduler, nonce coordinator, fee/budget control, reconciliation |
| Reader | Сканирование, получение и проверка данных, reorg, archive/backfill, checkpoints, read/delivery API |
| Consumer SDK | Inbox, contiguous cursor, lease/ACK, retry/DLQ, демонстрационная бизнес-проекция |
| UI | Jobs/CRUD, Explorer/recovery, политика scheduler, полноценный Benchmark Lab, workspace/profile/users с реальными состояниями и отказами |
| Прикладные БД | Local JobDraft CRUD с immutable publication snapshot; real remote PostgreSQL workspace/profile/views/notes, cross-device persistence |
| Эксперименты | Сильные baseline, воспроизводимые workloads, ablations, raw traces, аналитический отчет |
| Эксплуатация | Compose, конфигурация, миграции, health/metrics, резервные копии, runbooks |
| Документация | Quickstart, API, threat model, ограничения, отчет приемки, карта требований, AGENTS.md |
| Учебная поставка | ≥2 UML, пояснительная записка по9элементам, actual screenshots, источники/код, презентация, live demo и evidence readiness |

**P0** — обязательный функциональный MVP. **P1** — обязательные дополнения полного исследовательского релиза R1. **P2** — дальнейшее развитие, не входит в приемку R1. Готовность MVP не равна готовности R1. Внутренние названия M0–M8 означают этапы, а не фиксированные календарные обещания.

## 5. Что не входит в первую версию

- Проверка вычислений GPU, арбитраж результатов, рынок задач, escrow и автоматические выплаты.
- Свой блокчейн, consensus, мост между цепями, доказательство canonicality произвольного удаленного RPC.
- ZK, BLS, aggregate signatures, Account Abstraction/ERC-1271, шифрование payload, компрессия, сегментация нескольких независимых протоколов в одной blob.
- Бизнес-обработка payload внутри EVM. Контракт только регистрирует пакеты и проверяет подпись checkpoint.
- Мультисетевой production SaaS, SLA публичной сети, динамическая федерация publisher, плагины стороннего кода, онлайн-ротация producer keys.
- Неограниченная история без архива, недоказуемая полнота никогда не опубликованных событий, универсальный exactly-once для произвольного HTTP API.

## 6. Предпосылки гарантий

Гарантии локальной надежности предполагают исправный транзакционный storage с оговоренным fsync, корректный signer и выполнение протокола consumer. RPO=0 для crash не включает потерю диска. Проверка canonicality предполагает доверенный RPC либо собственные EL+CL и не выводится только из KZG. Финальность и доступность разделены. Проверка подписи не подтверждает истинность payload.

Срок отправки считается от durable acceptance и описывает SLO **отправки**, а не включения или финальности. Он зависит от доступности RPC, бюджета, возможности транспорта и нагрузки в пределах admission limits. Отказы intake и ожидание в producer outbox измеряются отдельно. При нарушенных предпосылках система показывает причину деградации, сохраняет данные и не переименовывает просрочку в успех.

## 7. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-CORE-001 | MVP поставляет все P0-компоненты, R1 — все компоненты таблицы состава и полную воспроизводимую демонстрацию | P0 | Чистое развертывание и сценарий end-to-end |
| REQ-CORE-002 | BB-1 имеет независимый versioned wire contract и не заявляет неиспытанную BAM-совместимость | P0 | Review README, ABI, SDK и compatibility matrix |
| REQ-CORE-003 | Reader работает без доступа к БД, API ключам и приватным ключам publisher | P0 | Восстановление с пустой БД в отдельном окружении |
| REQ-CORE-004 | Подпись и публикация не представляются как доказательство исполнения GPU или истинности данных | P0 | Проверка UI, документации и demo |
| REQ-CORE-005 | R1 включает все P0 и P1; P2 явно исключены из обязательной приемки | P0 | Матрица трассируемости и приемочный отчет |
| REQ-CORE-006 | Любая метрика преимущества сопровождается конфигурацией, сырыми данными и ограничениями сравнения | P1 | Повтор эксперимента независимым запуском |
| REQ-CORE-007 | Нереализованные функции, target values и измеренные результаты маркируются раздельно | P0 | Review релизных материалов |

## 8. Условие успешного проекта

Инженерная успешность определяется корректностью, восстановлением, воспроизводимостью и выполнением приемочных требований. Исследовательская успешность определяется качеством эксперимента: допустим результат, при котором новая политика не превосходит baseline, если причины, границы и отрицательные результаты честно показаны. Заявление о новизне формулируется как проверенная комбинация механизма и условий эксперимента; отсутствие найденного аналога не является доказательством мирового приоритета.

Если фактическая сеть не позволяет получить и проверить blob в выбранном окружении, этап M0 считается не пройденным. Подмена реального blob-пути mock-ответом допускается в unit tests, но не для приемки R1.

## 9. Учебная цель и расширение прикладного сценария

Рабочая тема для согласования с преподавателем: «Проектирование и разработка информационной системы проверяемого обмена событиями с адаптивной пакетной публикацией в Ethereum». Тема связывает предметную область, полноценное приложение, две прикладные БД и исследовательский вклад. Она не объявляется уже согласованной: approvedTopic, данные студента и личный календарь заполняются по фактам.

Оператор создаёт и редактирует локальный черновик GPU-задания, проверяет параметры, публикует JobCreated, наблюдает остальные события demo lifecycle и работу consumer. Исследователь использует полный Benchmark Lab, сохраняет shared view и аннотацию в облачном workspace, открывает их с другого устройства. Проверяемые правила — глава24. Это дополняет исходный протокол и исследование, не вводит доказательство вычисления GPU, рынок или выплаты.

Все исходные P0/P1 остаются обязательными. Новый комплект требует также нормAPP/CLOUD/COURSE. Учебный отчёт — отдельный будущий результат реализации; настоящий Markdown-архив содержит подробное ТЗ и материалы проектирования. Матрица критериев и путь подготовки отчёта/защиты заданы главами22–23.


---

<a id="chapter-03"></a>

# 01. Каталог требований и правила чтения

*Модульный источник: [docs/01_REQUIREMENTS.md](docs/01_REQUIREMENTS.md).*


## 1. Приоритет и нормативность

Версия1.1.0 содержит **314 уникальных нормативных требований: 204 P0 и 110 P1**. Сохранены все258 исходных требований и их приоритеты; добавлены18APP,18CLOUD и20COURSE. Полный R1 включает P0+P1. Девять P2 tickets остаются отдельным будущим развитием, включая необязательный обученный AI analyst. Оценивание не сокращает инженерный scope.

Нормативные слова применяются ко всей спецификации: типам, таблицам, алгоритмам, ошибкам и acceptance procedures, включая детали без отдельного REQ-ID. ID объединяет проверяемую группу норм, не заменяет окружающие правила. Все требования и плановые тесты здесь ещё не являются результатом реализации.

| Область | Количество | Основной источник |
|---|---:|---|
| CORE | 7 | [00_SCOPE.md](docs/00_SCOPE.md) |
| ARCH | 10 | [02_ARCHITECTURE.md](docs/02_ARCHITECTURE.md) |
| NFR | 8 | [02_ARCHITECTURE.md](docs/02_ARCHITECTURE.md) |
| PROTO | 14 | [03_PROTOCOL.md](docs/03_PROTOCOL.md) |
| CHAIN | 12 | [04_SMART_CONTRACTS.md](docs/04_SMART_CONTRACTS.md) |
| SCH | 16 | [05_SCHEDULER.md](docs/05_SCHEDULER.md) |
| REL | 16 | [06_DELIVERY_AND_RECOVERY.md](docs/06_DELIVERY_AND_RECOVERY.md) |
| DATA | 24 | [07_DATA_MODEL.md](docs/07_DATA_MODEL.md) |
| API | 24 | [08_API.md](docs/08_API.md) |
| SDK | 22 | [09_SERVICES_AND_SDK.md](docs/09_SERVICES_AND_SDK.md) |
| SEC | 20 | [10_SECURITY.md](docs/10_SECURITY.md) |
| UI | 22 | [11_UI.md](docs/11_UI.md) |
| TEST | 10 | [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md) |
| BENCH | 8 | [13_BENCHMARKS.md](docs/13_BENCHMARKS.md) |
| OPS | 37 | [14_DEVOPS.md](docs/14_DEVOPS.md), [15_RUNBOOKS.md](docs/15_RUNBOOKS.md) |
| ACC | 8 | [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md) |
| COURSE | 20 | [22_COURSEWORK_ALIGNMENT.md](docs/22_COURSEWORK_ALIGNMENT.md) |
| APP | 18 | [24_LOCAL_CRUD_AND_CLOUD.md](docs/24_LOCAL_CRUD_AND_CLOUD.md) |
| CLOUD | 18 | [24_LOCAL_CRUD_AND_CLOUD.md](docs/24_LOCAL_CRUD_AND_CLOUD.md) |

## 2. Как разрешать вопросы реализации

Точная protocol identity/ABI описана в03/04; scheduler —05; crash/finality/ACK semantics —06; storage —07; публичный HTTP —08; service interfaces —09. Остальные главы определяют security, UX, проверки, эксплуатацию и процесс. [SPEC_BASELINE](SPEC_BASELINE.md) — компактный набор общих решений. Единый файл BlobBus_TZ_FULL.md — снимок этих же источников, не альтернативная редакция.

При замеченном противоречии разработчик создает ADR/issue, указывает два конкретных положения и regression fixture. Он не выбирает удобный вариант молча и не меняет signed data/version ради обхода теста. Изменения должны быть внесены в модульные главы и затем в общий снимок.

## 3. Пользовательские сценарии и результаты

| Сценарий | Наблюдаемое поведение | Группы требований |
|---|---|---|
| Создать и отправить событие | Atomic outbox, stable digest, durable receipt, понятные ошибки | PROTO, DATA, API, SDK, REL |
| Сгруппировать несколько producer | Prefix, encoded bytes, normal share, urgent limits, объяснимое WAIT | SCH, NFR, BENCH |
| Сменить транспорт или повторить после timeout | EventId неизменен, UNKNOWN reconciled, paid duplicates учтены | CHAIN, REL, DATA |
| Независимо проверить историю | Canonicality + KZG/hash + ABI + подпись + authorization/schema | ARCH, PROTO, CHAIN |
| Восстановить consumer | Poll/lease, inbox+effect+cursor commit, ACK retry, gaps без skip | REL, DATA, API, SDK |
| Исследовать аномалию | Раздельные состояния, evidence, safe controls, RBAC, audit | UI, SEC, OPS |
| Проверить completeness | Finalized producer checkpoint и полный verified canonical prefix | PROTO, CHAIN, REL |
| Сравнить scheduler | Одинаковый offered cohort/resources, strong baselines, raw traces, uncertainty | BENCH, TEST, ACC |
| Выпустить и сопровождать | Pinned manifest, clean install, health, backups, runbooks, ownership | OPS, TEST, ACC |

## 4. Definition of product completion

MVP требует все P0 свойства и соответствующие gates G0–G4. Полный R1 требует все P0+P1, G0–G8, исследования и передачу, включая прикладные APP/CLOUD дополнения. Учебный комплект дополнительно проходит C0–C4; C5 фиксирует реальную подачу/защиту отдельно. NFR targets должны быть измерены на reference host, а не перенесены из чужой статьи. Невыполнение экономической гипотезы допустимо при корректном исследовании; нарушение signature/identity/nonce/durable delivery invariant блокирует релиз.

Полная связь каждой нормы с задачей и проверкой дана в [21_TRACEABILITY.md](docs/21_TRACEABILITY.md). Законченная реализация обязана дополнить эту матрицу фактическими code/test/run/evidence ссылками.

## 5. Дополнительные прикладные и учебные сценарии

| Сценарий | Наблюдаемое поведение | Нормы |
|---|---|---|
| Управлять заданием | Полный persisted local CRUD, CAS, физический DELETE DRAFT, запрет изменения PUBLISHED | APP; глава24 |
| Опубликовать draft | Одна local transaction, stable eventId/outbox, same-key recovery | APP/REL/DATA |
| Совместно анализировать | Remote workspace/profile/view/note, TLS/RLS, два устройства,409/outage | CLOUD; глава24 |
| Подготовить курсовую | UML,9элементов отчёта, каждый UI шаг с screenshot, formatting/reference/code review | COURSE;22–23/E–F |
| Защитить работу | Презентация,живой стенд,репетиция,фактические подтверждения подачи/защиты | COURSE; C0–C5 |

[CHANGELOG.md](CHANGELOG.md) объясняет изменения версии.


---

<a id="chapter-04"></a>

# 02. Архитектура и границы компонентов

*Модульный источник: [docs/02_ARCHITECTURE.md](docs/02_ARCHITECTURE.md).*


## 1. Логическая схема

```mermaid
flowchart TD
  P["Producer: business DB и outbox"] --> I["Publisher intake"]
  I --> Q["Очередь и scheduler"]
  Q --> X["Nonce coordinator и signer"]
  X --> E["Ethereum Registry"]
  P --> F["Direct fallback SDK"]
  F --> E
  E --> R["Независимый reader"]
  A["S3 archive"] --> R
  X --> A
  R --> A
  R --> D["Delivery API"]
  D --> C["Consumer: inbox и business DB"]
  Q --> U["Dashboard BFF"]
  R --> U
  B["Benchmark runner"] --> I
  B --> U
  U --> J["Local JobDraft API"]
  J --> P
  U --> W["Remote workspace PostgreSQL"]
```

Стрелки показывают движение данных, а не доверие. Archive считается недоверенным источником байтов. Доступ к chain reader осуществляет через явно выбранный источник canonicality. Ошибка UI не должна менять протокол или позволять отправить приватный ключ publisher.

## 2. Рекомендуемая структура monorepo

```text
apps/
  publisher/         # Fastify intake, scheduler worker, transaction reconciliation
  reader/            # scanner, retrieval, verifier, delivery
  dashboard/         # Next.js UI и BFF
  demo-producer/     # SQLite JobDraft/business/outbox, private HTTP, signing, publisher client
  demo-consumer/     # SQLite inbox/business/cursor, handlers
  benchmark-runner/  # CLI, traces, replay, analysis export
packages/
  protocol/          # typed data, hash, ABI codec, frame, limits
  sdk/               # producer/reader/consumer clients и interfaces
  config/            # строгие схемы configuration, manifests
  db/                # local/cloud migrations и repositories по отдельным ролям
  scheduler/         # pure policies, bounded selection, fee model
  chain/             # RPC adapters, raw tx, KZG backend interfaces
  archive/           # content-addressed S3 adapter, verification
  observability/     # metrics, redacted logger, tracing
  testkit/           # fixtures, faults, deterministic clock/RNG
contracts/
  src/ test/ script/
infra/
  compose/ monitoring/ ci/
experiments/
  workloads/ configs/ traces/ reports/
docs/
```

Публичный SDK не импортирует `apps/*` или внутренние SQL repositories. `protocol` не зависит от HTTP, ORM, S3 и системного времени. Scheduler имеет чистую детерминированную функцию выбора при явно переданных queue snapshot, clock, fee quote, budget snapshot и seed tie-break (основной tie-break неслучайный). IO и запись результатов находятся в worker.

## 3. Ответственность процессов

| Компонент | Вход | Выход | Собственное устойчивое состояние |
|---|---|---|---|
| Producer | Бизнес-команда, фиксированный manifest | Подписанный envelope, fallback tx | Business records, immutable outbox, last signed sequence |
| Intake | Envelope, auth context | Durable receipt или отказ | Events, lane heads, admission audit, policy version |
| Scheduler | Eligible queue, актуальные комиссии | Immutable batch plan | Deficits, rounds, reservations, decision reason |
| Tx coordinator | Batch plan, signer handle | Signed bytes, tx hash, receipt | Nonce allocation, attempts, fee replacements |
| Reader scanner | Registry logs и block headers | Occurrences и scan checkpoints | Block ancestry, ranges, cursor, reorg evidence |
| Reader verifier | Batch bytes, sidecar/data cells, manifest | Проверенные event variants | Verification evidence, conflicts, gaps, availability |
| Delivery | Verified canonical lanes, subscriptions | Leased deliveries, ACK results | Delivery attempts, remote contiguous cursors, DLQ |
| Consumer | Leased event | Local business result и ACK | Inbox, business projection, local lane cursor |
| Benchmark | Frozen configuration и workload | Traces, tables, uncertainty estimates | Run manifest, seeds, outputs, failed runs |

## 4. Физическое развертывание

Локальный reference deployment: Docker Compose с PostgreSQL, MinIO, publisher, reader, dashboard, demo services и monitoring profile. Execution/consensus инфраструктура либо внешняя тестовая сеть, либо отдельная конфигурация devnet с поддержкой текущего blob-формата. Anvil используется для контрактных тестов; сам по себе не доказывает интеграцию с consensus retrieval и active fork.

Один PostgreSQL instance допустим в demo, но используются отдельные `publisher`, `reader`, `control` schemas и роли с минимальными правами. Reader не имеет SELECT к publisher schema. BFF не получает DB superuser. Shared instance — общая зона отказа, это явно указывается в run report. Для проверки независимости reader требуется отдельная пустая БД и сетевой запрет доступа к publisher DB.

Один активный sender на publisher EOA. Вертикальное масштабирование API не увеличивает число подписантов и не снимает необходимость nonce coordinator. Несколько read replicas не принимают authoritative writes. R1 не обещает production active-active; два worker процесса должны безопасно конкурировать за leases в fault test.

## 5. Границы доверия

1. Producer API key разрешает прием запроса; EIP-712 подпись отдельно подтверждает автора. Компрометация API key не дает подписывать новые события, но может расходовать квоту и раскрывать доступные метаданные.
2. Publisher может задерживать, цензурировать, группировать и повторять события. Он не может незаметно изменить подписанные поля. Reader не доверяет reported event count, length, status или результату signature verification publisher.
3. Registry подтверждает факт вызова в принятой цепи. Blob registration не доказывает валидность приложения; metadata — claims до проверки reader.
4. KZG binds bytes to commitment; он не устанавливает, что соответствующая транзакция является canonical. Это проверяется отдельно через chain source.
5. Archive может удалить, подменить или задержать объект. Reader проверяет hash/commitment, контекст и происхождение; ответ HTTP 200 не означает достоверность.
6. Consumer SDK гарантирует локальную идемпотентность только при общей транзакции inbox, cursor и бизнес-эффекта. Обычный внешний POST требует отдельного контракта идемпотентности.

## 6. Синхронные и асинхронные границы

HTTP 202 intake возвращается после commit события, lane position, policy snapshot и queue entry. Внутренний wake-up scheduler может быть потерян: периодический tick обнаружит durable queue. Успешный `eth_sendRawTransaction` означает только принятие RPC. Receipt проверяется в scanner/reconciler. Finalized event становится доступным consumer только после всех проверок и достижения непрерывного lane prefix.

SSE используется для обновления экрана, а не как единственная доставка. Пропущенный hint восстанавливается read API/poll. Background jobs должны быть идемпотентны: повторное сканирование блока, архивирование того же blob, decode, ack и reconciliation не создают новый бизнес-факт.

## 7. Archive layout

Рекомендуемые ключи объектов:

```text
bb1/{chainId}/{registry}/blobs/{versionedHash}/blob.bin
bb1/{chainId}/{registry}/batches/{keccakBatchBytes}/batch.bin
bb1/{chainId}/{registry}/evidence/{blockHash}/{txHash}/{logIndex}.json
bb1/{chainId}/{registry}/manifests/{manifestDigest}.json
```

`blob.bin` — ровно 131072 bytes. `batch.bin` — канонические ABI bytes. Evidence JSON содержит chainId, registry, block/tx/log identifiers, commitment, source retrieval metadata и формат proof, но не заменяет проверку canonicality. Для calldata архивируется также исходный tx input и receipt/log references; batchHash проверяется по данным контракта.

Ключ content-addressed immutable: существующий объект с другими байтами — security incident. PUT выполняется с conditional semantics либо проверкой existing hash при повторе. Временный staging key не становится AVAILABLE до завершения hash/length/commitment verification. Manifest archive coverage задает network, registry, block interval, список отсутствующих объектов и checkpoint bounds. Наличие всех ключей по листингу bucket не является доказательством полноты chain scan.

Минимальная проектная retention raw blobs — 90 дней, но данные для объявленного восстанавливаемого диапазона и воспроизводимых экспериментов нельзя автоматически удалять при достижении 90 дней. Политика удаления требует explicit export и операционного действия. Online PostgreSQL также не удаляет события, подписи, occurrences и policy history в R1.

## 8. Изоляция времени и случайности

В процессе durations измеряются monotonic clock; persisted timestamps — UTC epoch milliseconds. Server restart восстанавливает deadline из acceptedAt и duration, фиксирует clock skew и не сдвигает старые deadlines. При системном времени, ушедшем назад сверх допуска конфигурации, intake останавливается до диагностики, чтобы не продавать ложные SLO. Benchmark использует виртуальное время; продакшн код не обращается к wall clock внутри pure policy. RNG jitter получает отдельный seed в тестах и криптографически безопасный источник там, где это влияет на секреты. Идентичность события от RNG не зависит.

## 9. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-ARCH-001 | Protocol package не зависит от IO, DB, RPC и времени; код codec/hash общий для producer/publisher/reader | P0 | Dependency check и unit tests |
| REQ-ARCH-002 | Reader восстанавливает поток без publisher database и собственной предварительной истории | P0 | Independent recovery test |
| REQ-ARCH-003 | Все durable workers допускают повторное выполнение; ephemeral wake-up не является единственной очередью | P0 | Crash/restart и lost notification |
| REQ-ARCH-004 | Роли DB и сеть запрещают reader доступ к publisher schema | P0 | Permissions integration test |
| REQ-ARCH-005 | Archive objects immutable, content-addressed и проверяются до AVAILABLE | P0 | Подмена, truncated upload, repeated PUT |
| REQ-ARCH-006 | Network capability manifest хранит fork, RPC methods, KZG backend и проверенное retrieval поведение | P0 | Артефакт этапа M0 |
| REQ-ARCH-007 | Monorepo сохраняет разделение protocol, scheduler, chain adapters и service IO | P0 | Architectural review и import rules |
| REQ-ARCH-008 | Benchmark исполняет те же production codec/policy modules с injected clock/fee sources | P1 | Commit/module identity в run manifest |
| REQ-ARCH-009 | Сканирование canonical chain, verification байтов и application delivery имеют независимые checkpoints | P0 | Recovery tests и DB review |
| REQ-ARCH-010 | Archive retention и опубликованный recoverable range согласованы; истекший retention не считается сохраненной историей | P1 | Restore выбранного declared range |

## 10. Нефункциональные цели

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-NFR-001 | На reference host 4 vCPU/8 GiB/SSD admission выдерживает 100 accepted events/s, payload ≤1024, 20 producers, concurrency 32, p95 ≤250 ms за 10 минут без RPC в critical path | P1 | Нагрузочный отчет с observed acceptance/refusals |
| REQ-NFR-002 | Scheduler tick p95 ≤100 ms при 100000 queued events; чтение payload ограничено выбранными candidates | P1 | Profiling, query plans, memory trace |
| REQ-NFR-003 | Demo восстанавливает обработку за ≤60 s после рестарта при исправных DB/RPC, без потери committed events | P0 | Controlled crash test |
| REQ-NFR-004 | Backup drill демонстрирует RPO ≤24 h и RTO ≤4 h; эти значения не распространяются на crash-only RPO | P1 | Полный restore drill с журналом |
| REQ-NFR-005 | Critical path не использует float для uint64, wei, sequence, gas accounting или hash input | P0 | Static review и boundary tests |
| REQ-NFR-006 | Релизные зависимости, compiler, container digests, active fork и trusted setup version закреплены | P0 | Lockfiles, SBOM, deployment manifest |
| REQ-NFR-007 | Ошибка одного payload/lane не блокирует независимые lane при сохранении общих resource limits | P0 | Poison event и mixed batch test |
| REQ-NFR-008 | UI и API одинаково показывают verification, availability, canonicality и consumer state отдельно | P0 | Contract/UI integration tests |

Эти числа — acceptance targets для заданного стенда. Разработчик обязан приложить фактические результаты и объяснить невыполнение; запрещено выдавать target за benchmark. CPU quota, storage durability, source of chain time и локальность DB фиксируются в отчете.

## 11. Прикладная архитектура курсовой

Local JobDraft API и remote workspace PostgreSQL включаются в полный R1. Их ownership, transport и transaction boundaries фиксирует [24_LOCAL_CRUD_AND_CLOUD](docs/24_LOCAL_CRUD_AND_CLOUD.md). Producer остаётся владельцем локальной SQLite и подписания; BFF проксирует строго определённые команды, не принимает ключ из browser. Cloud хранит прикладные mutable metadata, не queue/nonce/cursor и не authoritative chain evidence.

Course-demo открывает HTTPS gateway двум устройствам, сохраняя DB/signer/internal APIs приватными. Local/cloud migration ledgers независимы; profile provisioning не является distributed transaction с созданием local account. Отказ cloud деградирует workspace UI, но не переводит события в INVALID и не останавливает reconciliation. Детальные diagram-as-code и пояснения двух видов UML находятся в [приложенииE](appendices/E_UML_MODELS.md); общий flowchart выше остаётся дополнительной схемой компонентов.


---

<a id="chapter-05"></a>

# 03. Прикладной протокол BB-1

*Модульный источник: [docs/03_PROTOCOL.md](docs/03_PROTOCOL.md).*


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

EIP-712 сам по себе не обеспечивает replay protection [S01](docs/20_SOURCES.md): защита задается domain, lane position, previousEventId и durable dedup. Повтор исходного события в другом batch сохраняет identity. Другой registry или chainId требует новой подписи и нового eventId. Агрегатор не включен в domain, поэтому direct fallback не требует переподписывать событие.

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

См. [04_SMART_CONTRACTS.md](docs/04_SMART_CONTRACTS.md), [06_DELIVERY_AND_RECOVERY.md](docs/06_DELIVERY_AND_RECOVERY.md), [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md).


---

<a id="chapter-06"></a>

# 04. Контракт регистрации и интеграция с Ethereum

*Модульный источник: [docs/04_SMART_CONTRACTS.md](docs/04_SMART_CONTRACTS.md).*


## 1. Назначение и ограничения

Контракт `BlobBusRegistry` связывает appId и метаданные batch с конкретной транзакцией. Он не хранит очередь, payload, ledger последовательностей или бизнес-состояние. Он не проверяет подписи всех records. Поэтому successful receipt не означает valid event. Полная проверка выполняется независимым reader.

R1 использует один immutable registry. Нет owner, upgrade proxy, pause, payable функций, fee collection, allowlist storage, токена и внешних вызовов. Авторизация producer задается manifest reader, а не разрешением отправить транзакцию. Переразвертывание контракта меняет EIP-712 domain и является новой средой с новыми подписями.

Solidity compiler и `evmVersion` фиксируются на M0 после проверки active fork. Нужен opcode BLOBHASH; локальный эмулятор без корректного blob transaction path не заменяет интеграционные испытания. Для checkpoint применять закрепленные версии OpenZeppelin EIP712/ECDSA либо эквивалентную проверенную библиотеку после ADR; в reference implementation используется OpenZeppelin.

Минимальные checkpoint методы и их unit tests входят в P0 и развертываются сразу вместе с batch methods: immutable контракт нельзя дополнять позднее без смены domain. Полный relay/reader/checkpoint completeness workflow остается P1.

## 2. Полный публичный интерфейс

```solidity
interface IBlobBusRegistry {
    struct Checkpoint {
        bytes32 appId;
        bytes32 streamId;
        address producer;
        uint64 producerEpoch;
        uint64 lastSequence;
        bytes32 lastEventId;
        uint64 issuedAtMs;
    }

    event BlobBatchPublished(
        bytes32 indexed appId,
        bytes32 indexed versionedHash,
        address indexed publisher,
        uint16 codecVersion,
        uint32 byteLength,
        uint32 messageCount,
        uint8 blobIndex
    );

    event CalldataBatchPublished(
        bytes32 indexed appId,
        bytes32 indexed batchHash,
        address indexed publisher,
        uint16 codecVersion,
        uint32 byteLength,
        uint32 messageCount
    );

    event CheckpointPublished(
        bytes32 indexed checkpointId,
        bytes32 indexed appId,
        address indexed producer,
        bytes32 streamId,
        uint64 producerEpoch,
        uint64 lastSequence,
        bytes32 lastEventId,
        uint64 issuedAtMs,
        address relayer
    );

    error InvalidAppId();
    error UnsupportedCodec(uint16 supplied);
    error InvalidByteLength(uint256 supplied);
    error InvalidMessageCount(uint32 supplied);
    error InvalidBlobIndex(uint8 supplied);
    error MissingBlob();
    error MultipleBlobsNotSupported();
    error InvalidCheckpointFields();
    error InvalidCheckpointSignature();

    function publishBlob(bytes32 appId, uint16 codecVersion,
        uint32 byteLength, uint32 messageCount, uint8 blobIndex)
        external returns (bytes32 versionedHash);

    function publishCalldata(bytes32 appId, uint16 codecVersion,
        uint32 messageCount, bytes calldata batchBytes)
        external returns (bytes32 batchHash);

    function publishCheckpoint(Checkpoint calldata cp,
        bytes calldata signature) external returns (bytes32 checkpointId);

    function hashCheckpoint(Checkpoint calldata cp)
        external view returns (bytes32 checkpointId);

    function domainSeparator() external view returns (bytes32);
}
```

`hashCheckpoint` и `domainSeparator` — диагностические view helpers. Они не создают state и не являются единственным oracle правильности SDK: независимые vectors обязательны. Конструктор reference contract не принимает owner и вызывает EIP712 с `BlobBus`, `1`. Внешние constant getters допустимы только если документированы ABI. Empty calldata, неизвестный selector и переданный ETH отклоняются стандартным nonpayable/no-fallback поведением.

## 3. Проверки функций

### 3.1 publishBlob

Порядок ошибок фиксируется для предсказуемых tests:

1. appId !=0, иначе `InvalidAppId`.
2. codecVersion ==1, иначе `UnsupportedCodec`.
3. 1≤byteLength≤126972, иначе `InvalidByteLength`.
4. 1≤messageCount≤256, иначе `InvalidMessageCount`.
5. blobIndex==0, иначе `InvalidBlobIndex`.
6. `blobhash(0)!=0`, иначе `MissingBlob`.
7. `blobhash(1)==0`, иначе `MultipleBlobsNotSupported`.
8. Emit `BlobBatchPublished` с `publisher=msg.sender`, return blobhash(0).

Контракт не имеет доступа к полным blob bytes и не может сравнить actual byte length или messageCount с содержимым. Их проверит reader. Поле versionedHash не передается вызывающим: оно извлекается opcode из transaction blob hashes. Registration с metadata, которая не соответствует blob, останется on-chain фактом, но не пройдет application verifier.

### 3.2 publishCalldata

Проверки appId, codec, actual `batchBytes.length` и messageCount аналогичны. Length берется из calldata, пользователь не задает отдельную длину. `batchHash=keccak256(batchBytes)`. Emit с `publisher=msg.sender`. Полный ABI decode batch и signatures не выполняются. В R1 publisher использует обычную type-2 transaction без blobs; транзакция с лишними blobs для этого метода не используется и не включается в экономические baseline без отдельного объяснения.

### 3.3 publishCheckpoint

Проверяются nonzero appId/streamId/producer; согласованность пары lastSequence/lastEventId; длина signature65; low-s; v27/28; recovered address==cp.producer. Сначала поля, затем подпись. Все ошибки подписи нормализуются к `InvalidCheckpointSignature`, чтобы внешняя ABI не зависела от внутреннего enum библиотеки. Epoch0 допустима. issuedAtMs не используется как TTL и не проверяется против block.timestamp; это пользовательское диагностическое поле.

Digest точно соответствует [03_PROTOCOL.md](docs/03_PROTOCOL.md). Caller может быть любым relayer. В event сохраняется `relayer=msg.sender`. Registry не проверяет allowlist и не хранит highest sequence: повтор того же checkpoint может породить еще один occurrence; consumer/reader dedup по checkpointId. Lower compatible checkpoint не отклоняется. Publishing checkpoint не создает соответствующие Event records и не гарантирует их доступность.

## 4. Deployment manifest

После M0/M2 в репозитории создается versioned manifest. Ниже перечислены обязательные поля; конкретные адреса нельзя подставлять до реального deployment:

| Поле | Источник/проверка |
|---|---|
| chainId, chainName | RPC `eth_chainId` и конфигурация среды |
| genesisHash или иной устойчивый network fingerprint | Chain provider, проверка при старте |
| registryAddress, deploymentTx, deploymentBlockNumber, deploymentBlockHash | Фактический receipt и canonical block |
| runtimeBytecodeHash, creationBytecodeHash | Артефакты build и `eth_getCode` |
| compilerVersion, optimizer settings, evmVersion | Foundry/build metadata |
| sourceCommit, ABI digest, artifact digests | Release pipeline |
| eip712Name/version/domainSeparator | Контракт и независимый SDK расчет |
| codecVersion, magic, max lengths | BB-1 constants |
| activeFork, blob wrapper type, KZG binding/setup digest | M0 capability test |
| firstScanBlock | Deployment block, не произвольный «последний» блок |

SDK при запуске сверяет chainId, network fingerprint, contract codehash и domain. При несовпадении write operations блокируются. Read-only диагностический режим обязан показывать mismatch, а не продолжать будто это та же среда.

## 5. Blob transaction и KZG adapter

Подписывается type-3 blob transaction с одним blob, correct versioned hash, destination Registry, ABI input publishBlob, value0 и nonce из durable coordinator. Network serialization формируется совместимой закрепленной библиотекой. После PeerDAS формат распространения и proof material может отличаться от исходного EIP-4844; нельзя просто скопировать старый wrapper и считать его пригодным [S02–S04](docs/20_SOURCES.md).

M0 обязан экспериментально проверить: построение корректного blob, commitment, нужного proof material; прием RPC; inclusion; receipt/log; получение всех bytes reader через доступный EL/CL/archive path; независимую сверку versioned hash. Сохраняются sanitized request/response evidence, версии узлов и библиотек. Ошибка bindings либо отсутствующий retrieval path блокируют релиз, а не переключаются молча на mock.

Если у reader уже есть полный blob из недоверенного archive, допускается повторно вычислить KZG commitment и сравнить полученный versioned hash с canonical tx. Наличие исходного transport proof не является обязательным для этого метода полной проверки. При восстановлении из cells проверяются соответствующие cell proofs и библиотечная реконструкция. Один совпавший cell и Merkle proof произвольного app-root не доказывают весь batch.

## 6. Canonical occurrence и finality

Для каждого log reader хранит `(chainId,blockHash,txHash,logIndex)`, block number, parentHash, receipt status, tx index, log address/topics/data, транспорт и hash binding. Receipt status обязан быть1. Проверяется tx `to==registry`, method selector, appId и metadata. Для blob также проверяется, что emitted versionedHash равен tx.blobVersionedHashes[0] и blobIndex0. Direct-call restriction BB-1 исключает необходимость trace API.

Первая запись имеет INCLUDED, затем FINALIZED после сверки finalized head принятого chain source. Номер блока без blockHash недостаточен. Повторный scan использует immutable block identity. Если неfinalized ветка меняется, occurrences помечаются ORPHANED, а valid signed content сохраняется. Canonical verified duplicate может поддерживать доступность event даже если другая occurrence orphaned. Для finalized ancestry conflict останавливаются application delivery и дальнейшие mutations, требующие уверенности в истории; запускается runbook.

## 7. Газ, стоимость и отказ публикации

До подписания выполняются gas estimate с реальным input, проверка active network tx gas cap, balance и budget reservation. Max fee caps — верхний предел, а не actual expense. Любой reverted paid transaction учитывается в расходах. Не фиксировать константой старый calldata cost без учета active fork, floor и estimateGas [S05](docs/20_SOURCES.md). Пределы газа/количества blobs берутся из capability manifest; параметры одной сети не выдаются за универсальные.

R1 не обещает hardcoded upper gas estimate для всех batch payload patterns. Gas snapshots контракта обязательны как regression baseline с конкретным compiler/fork; regression threshold10% инициирует review, а не автоматически доказывает ошибку. Для publishBlob calldata мала, но общий расход включает blob gas и submission overhead.

## 8. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-CHAIN-001 | Registry реализует точный ABI, emit-only batch registration, без admin/proxy/payable/business storage | P0 | Solidity review, ABI diff, Foundry tests |
| REQ-CHAIN-002 | publishBlob получает hash через BLOBHASH и допускает ровно один blob index0 | P0 | Zero/one/two blobs и metadata edge cases |
| REQ-CHAIN-003 | publishCalldata использует actual bytes length и Keccak batchHash | P0 | Измененный input/hash/length |
| REQ-CHAIN-004 | Checkpoint проверяется тем же EIP-712 domain и strict ECDSA, relayer не ограничен | P0 | SDK/Solidity digest equality, invalid signer |
| REQ-CHAIN-005 | Deployment manifest содержит реальные receipt, codehash, compiler/fork и firstScanBlock | P0 | Fresh deployment и startup mismatch tests |
| REQ-CHAIN-006 | Blob path реально работает на выбранном fork и проверяется независимым retrieval | P0 | M0 capability gate + R1 end-to-end |
| REQ-CHAIN-007 | Reader проверяет log/receipt/tx/commitment связи, а не только event signature | P0 | Подмена canonicality и source data |
| REQ-CHAIN-008 | Finality хранится отдельно от verification/availability; finalized ancestry conflict вызывает HALT | P0 | Reorg и finality alarm tests |
| REQ-CHAIN-009 | Fee estimate учитывает активный fork, gas limit и balance; actual cost основан на receipt | P0 | Calldata/blob/revert accounting |
| REQ-CHAIN-010 | Контрактный artifact воспроизводим и не содержит непроверенных deployed addresses | P0 | Clean build и bytecode compare |
| REQ-CHAIN-011 | SDK/reader явно отвергают неподдерживаемый domain/fork/registry, не делают silent downgrade | P0 | Capability mismatch tests |
| REQ-CHAIN-012 | Полный blob из archive независимо связывается с tx через KZG commitment/versioned hash | P0 | Corrupt archive и false proof tests |

## 9. Контрактный review checklist

Проверить порядок/типы event fields; max bounds; selector/event topic hashes из compiler ABI; отсутствие dynamic external call/reentrancy surface; domain behavior при изменении chainId; signature malleability; low-s; repeated checkpoint; нулевые ID; overflow перед cast длины; поведение nonpayable; корректность blobhash opcode под выбранным EVM; отсутствие лишнего state; licensing заимствованных библиотек. Private test keys не должны совпадать с signer тестовой сети. Deploy в реальную сеть и трата средств выполняются только в отдельной явно настроенной среде разработки, не являются результатом предоставления этого ТЗ.


---

<a id="chapter-07"></a>

# 05. Scheduler: точный алгоритм и экономическая модель

*Модульный источник: [docs/05_SCHEDULER.md](docs/05_SCHEDULER.md).*


## 1. Исследовательская задача

Scheduler выбирает **когда отправлять, какие события включить и какой транспорт применить**. Он работает с уже принятыми durable events и обязан сохранять lane prefixes, resource limits и identity. Цель сравнения — стоимость при контролируемых сроках отправки и обслуживании разных producer. Экономия является гипотезой; допустимость политики сначала определяется correctness, затем измерениями.

BB-1 v1 не использует RL, неизвестные будущие цены и исторический hindsight для решения на текущем шаге. Fee predictor получает только наблюдения до decision timestamp. Baseline и предлагаемая политика работают с одинаковыми bytes, fee model, admission envelope и ресурсами.

## 2. Deadline и измеряемые моменты

```text
createdAtMs            # заявлено producer; только диагностическое
outboxCommittedAt      # локальное время генератора/producer
firstSubmissionAt      # первая попытка intake, включая отказ
acceptedAt             # серверный durable commit
dispatchDeadline       # acceptedAt + classDuration(policyVersion)
dispatchAt             # первое подтвержденное RPC acceptance
includedAt             # canonical block timestamp/локальное наблюдение раздельно
finalizedAt            # наблюдение finalized state
appliedAt              # consumer commit
```

| Class | Код | D по умолчанию |
|---|---:|---:|
| urgent | 1 | 15000 ms |
| standard | 2 | 60000 ms |
| bulk | 3 | 300000 ms |

Deadline фиксируется при acceptance и не меняется задним числом при новой policy revision. Producer не может ускорить публикацию подделкой createdAtMs. Запрошенный класс проверяется against auth entitlement. При unavailable RPC, exhausted budget, capacity overload или infeasible tx срок может быть нарушен; reason сохраняется. Measurement дополнительно показывает outbox→dispatch и firstSubmission→acceptance, включая rejected/censored events.

`dispatchAt` означает RPC acceptance, а не finality. Если RPC принял запрос, но ответ потерян, фактическое acceptance time неизвестно. В trace фиксируется interval/unknown, а later receipt не превращается в выдуманное точное время отправки. Для deadline статистики применяется консервативная верхняя оценка known acceptance либо отдельная censored категория.

## 3. Данные входа

`PolicyInput`: snapshot id, policyVersion, now, current head hash/height, quote timestamp/head, per-producer weight и tokens, bounded queue heads, ancestor dependencies, durable budget/reservations, active attempts, deficit/cursor state. Candidate records включают eventId, laneId, sequence, signed class, acceptedAt/deadline, payload length, exact marginal encoded bytes и ссылку на immutable payload, без загрузки всего payload.

`PolicyDecision` имеет ровно один action: WAIT, PUBLISH, BLOCKED или EMPTY. Содержит reason enum, selected eventIds в порядке, transport, size/count, cost estimates обоих feasible transports, deadline slack, normal reserve usage, policyVersion, quote/head ids, prediction version, scan bounds и ledger deltas. Решение журналируется до SIGNED. Нельзя восстановить решение только из текущей policy, если на момент принятия действовала старая версия.

## 4. Eligibility и prefix

В lane выбирается самый ранний queued event, не зарезервированный активным attempt. Его predecessors либо уже имеют recognized published occurrence, либо входят раньше в этот же immutable batch plan. Публикация later event не может заменить публикацию отсутствующего predecessor. Если predecessor уже находится в UNKNOWN/SUBMITTED attempt, lane до reconciliation не включается в другой batch. R1 допускает максимум одну nonce family без canonical mined receipt на один publisher EOA. После canonical mined receipt любого status при доступном бюджете разрешается следующий nonce, не требуется ждать finality; event и monetary reservations сохраняются по правилам06.

В nonfinal reorg очередь и attempt reconciler определяют, какие events требуют повторной публикации. Эвристика scheduler не принимает это решение самостоятельно. Если independent reader уже подтвердил canonical finalized duplicate через fallback, событие можно закрыть как external fulfillment до SIGNED; после SIGNED требуется обычная reconciliation, так как старый tx все еще может быть включен и оплачен.

`effectiveDeadline(head)` — минимум собственных deadlines queued records данной lane, которые требуют этот head как prefix. Он поддерживается индексом/материализованной сводкой; не пересчитывается полным чтением100000payloads. Это не меняет исходные индивидуальные deadlines. Urgent потомок может сделать необходимый prefix urgent-кандидатом. Пропущенный predecessor вне очереди не создается синтетически.

## 5. Размер и ограничение обхода

Capacity `C=126972`, fixed ABI overhead `H=224`, usable marginal capacity `U=C−H`. Event cost для packing `s(e)=544+pad32(payloadLen)`. Перед build выполняется реальная ABI encode и контроль length. Byte count никогда не заменяется числом сообщений.

Default limits одного tick: максимум1024 candidate records,4096 просмотренных metadata rows,256 selected records,256 producer/lane head candidates в одном page. Cursor обхода переносится между ticks. Незапрошенные rows не считаются отсутствующими; queue coverage и deferred candidates логируются. SQL использует indexes head/deadline/status, а не OFFSET по всей очереди. Эти значения — конфигурация scheduler, acceptance проверяет и ограниченность, и отсутствие starvation из-за вечного одного и того же page.

EDF shortlist получается отдельным indexed запросом earliest effectiveDeadline и объединяется с rotating DRR page. Перед WAIT обязательно читается global MIN effectiveDeadline по сводкам всех eligible lane в согласованном snapshot; для этого не загружаются payload. Если minimum неизвестен из-за неполной/устаревшей сводки, WAIT запрещен, reason=SCAN_BUDGET_EXHAUSTED. Ограничение candidate page не дает права проигнорировать уже due lane вне этого page.

Если single event не помещается в пустой batch, это ошибка codec/admission (при max payload8192 происходить не должно), событие карантинируется и поднимается incident. Если не помещается в остаток, оно остается head следующего batch; scheduler может взять другой независимый lane, не перепрыгивая через него внутри его lane.

## 6. Fairness и EDF/DRR

Fairness entity — producer EOA в app, а не количество stream. Weight — целое1..100, default1; policy не дает producer менять свой вес. Для нескольких lane одного producer используется устойчивый round-robin с tie-break по laneId, затем sequence. Основной tie-break глобально: effectiveDeadline, acceptedAt, producer bytes, laneId, sequence, eventId. При одинаковом snapshot результат детерминирован.

### 6.1 Формирование набора

1. Выделить urgent heads: effectiveDeadline≤now+guard либо ancestor нужен already-due descendant. Guard initial2000ms.
2. Определить normal eligible producers — имеют eligible heads вне urgent pool. Reserve `R=floor(0.20×U)` при их наличии.
3. Выбрать normal DRR records до достижения R marginal bytes или исчерпания eligible normal queue. Последний целый record может превысить R, если помещается в общий batch. События не режутся. Эта фаза защищает нормальный трафик от постоянного urgent flood.
4. Заполнить доступную остальную емкость urgent EDF, соблюдая prefix. EDF не меняет подписи/класс исходных records.
5. Остаток заполнить normal DRR; неиспользованный reserve передается urgent, чтобы политика оставалась work-conserving.
6. Если urgent head не помещается, не увеличивать capacity; зафиксировать capacity reason и включить в ближайший возможный следующий batch.

После добавления каждого record virtual lane head продвигается, dependency/effectiveDeadline пересчитываются для следующего record, а принадлежность urgent/normal pool определяется заново. Начальные pools не считаются неизменными. Нельзя включить successor лишь потому, что он находился в исходном shortlist, если его predecessor не включен и не выполнен.

Разделение на urgent и normal не означает абсолютной гарантии общего weighted fairness. В экспериментах fairness измеряется по всему трафику и отдельно по классам. 20% reservation защищает normal pool при feasible records и активном sender; не гарантирует срок каждой lane при превышении пропускной способности.

### 6.2 Weighted DRR

`quantum(p)=1024×weight(p)` marginal bytes. `deficit(p)` сохраняется между batches и ограничен сверху `2×126972`. При посещении активного producer в новом DRR round ему один раз добавляется quantum. Producer с достаточным deficit может передать head, списав s(e), пока fits capacity. Если deficit недостаточен, cursor идет дальше. Для max-size single record и weight1 нужно не более9 credited visits; ограничение row scans не позволяет бесконечно вращать loop внутри tick. Накопленный cursor/round продолжится следующим tick.

Для inactive producer deficit сохраняется ограниченно, но не увеличивается без pending eligible events. При новом policy weight old deficit не пересчитывается ретроспективно; применяется cap и новый quantum на следующем round. DRR fairness ledger списывает **только DRR-selected bytes**. Urgent EDF service учитывается отдельным `urgentServedBytes` и token budget; не маскируется как fair share. Это исключает неограниченный отрицательный deficit и позволяет отдельно исследовать влияние urgent traffic.

Ledger delta резервируется вместе с attempt. Один logical attempt, включая fee replacements, учитывается один раз. До SIGNED cancellation возвращает selection reservation и DRR debits. Finalized reverted attempt возвращает service credits, но расход газа остается debit денежных средств. До финальности revert reservations/credits сохраняются; при orphan receipt attempt возвращается к reconciliation. Для UNKNOWN credits не возвращаются; иначе один event получил бы многократную приоритетную квоту.

Earned quantum/round/cursor и tentative selected-byte debit — разные поля. Если bounded selection не выбрала ни одного события из-за недостатка deficit или scan limit, worker выполняет отдельный **progress-only commit**: CAS по schedulerStateRevision сохраняет заработанный quantum, round и cursors без event reservation, service debit, nonce и money budget. Пустой batch не кодируется. `(producer,lastCreditedRound)` исключает double-credit при retry одного шага. При непустом PUBLISH earned progress и debits фиксируются вместе с attempt. При WAIT tentative DRR simulation не применяется повторно: сохраняются decision/wakeAt и discovery cursor, но earned/debit deltas либо остаются в cached plan с base revision до PUBLISH, либо полностью отбрасываются и пересчитываются от durable DRR state. Повтор WAIT не увеличивает credit за тот же round. Конкурирующий CAS failure требует replan.

### 6.3 Urgent admission tokens

Urgent право ограничивается токенами по marginal bytes, per producer и global. Начальные проектные defaults: producer rate8192 bytes/s, burst32768; global rate16384 bytes/s, burst126972. Tokens пополняются по elapsed monotonic duration, saturating cap. При рестарте используется persisted refill timestamp с защитой clock skew; неизвестный elapsed не дает бесконечного burst. При class1 event прием атомарно списывает tokens только после проверки подписи и dedup; duplicate не списывает повторно. Tokens не покупаются и не являются токеном блокчейна.

Если токенов нет, intake отвечает429 с retryAfter и code `URGENT_QUOTA_EXCEEDED`; он не меняет подписанный serviceClass на standard. Producer может создать новое событие другого класса только согласно собственной бизнес-логике и до подписания позиции; переподпись уже принятой позиции будет equivocation. Defaults — защита от flood, не доказанная модель chain capacity. Подбор значений сохраняется в benchmark config и policy version.

## 7. Модель стоимости

Для одного и того же candidate batch оцениваются feasible calldata и blob:

```text
Ccalldata_est = gasEstimateCalldata × executionPriceEstimate
Cblob_est = gasEstimateBlobRegistration × executionPriceEstimate
            + blobGasPerBlob(activeFork) × blobBaseFeeEstimate
Cactual(tx) = receipt.gasUsed × receipt.effectiveGasPrice
              + receipt.blobGasUsed × receipt.blobGasPrice
```

Все суммы integer wei. Для calldata blob слагаемое0. Не использовать maxFee caps как actual price. Для deadline/budget decision сохраняются both estimate и upper reserved cost:

```text
reservation = gasLimit × maxFeePerGas
            + blobGasLimit × maxFeePerBlobGas
```

Верхняя reservation уменьшается после finalized receipt либо доказанного safe pre-sign cancellation; nonfinal receipt дает provisional actual observation, но не освобождает upper budget в reference R1. На fee replacement резервируется дельта верхней суммы, а не второй независимый бюджет за тот же nonce; окончательные фактические расходы списываются по finalized canonical receipt. Если одновременно оплачены duplicate transactions разных sender/nonce, каждая входит в системную стоимость. Gas spent reverted transactions также входит. Orphan provisional receipt не считается canonical расходом и сохраняется лишь как история наблюдения.

Network gas cap, calldata floor и estimateGas failure могут сделать transport infeasible. Тогда выбор идет среди оставшихся вариантов. Если оба infeasible либо нет денег, decision BLOCKED с точной причиной. Нельзя уместить over-limit batch только снижением gasLimit. Допускается пересобрать меньший batch **до SIGNED** и заново рассчитать costs.

### 7.1. Область бюджета и период учета

Reference R1 использует явный **totalBudgetWei** на context `(chainId,registry,appId,senderAccount)` без автоматического суточного сброса. Условие допуска: `finalizedActualDebits + activeUpperReservations + newReservation <= totalBudgetWei`. Действующий cap и revision сохраняются в decision. Увеличение/уменьшение cap — audit-able policy mutation; снижение ниже существующих обязательств блокирует новые отправки, но не удаляет ledger. Баланс EOA проверяется дополнительно, он не заменяет budget. У benchmark-run есть дополнительный собственный cap `budgetLimitWei`; должны одновременно выполняться оба ограничения. Fallback sender имеет отдельный budget/ledger; системный отчет суммирует его расходы с publisher.

Суточные/скользящие лимиты не входят в BB-1 R1. Это устраняет неоднозначность midnight reset, поздней финальности и переносов reservations; расширение окна учета требует отдельного ADR и тестов. Provisional receipts не уменьшают upper reservation до finality. Изменение budget policy не переписывает уже подписанный tx и не создает возможность реально отозвать старую подпись.

## 8. Выбор транспорта

Из feasible вариантов выбирается минимальный current estimated total cost для **одного и того же набора событий**. При равенстве choose calldata как детерминированный tie-break. Для blob count1; utilization=`len(batchBytes)/126972` и framing utilization считаются отдельно. Никакой минимальной заполненности нет как безусловного запрета срочной отправки: deadline может требовать неполный batch.

Cost allocation по events используется лишь для отчетности: fixed overhead распределяется пропорционально marginal bytes; total allocation должна точно суммироваться к tx expense с остатком integer rounding у самого малого eventId. Это не механизм платежей и не приписывает actual costs отвергнутым событиям как будто они были доставлены.

## 9. Решение ждать

Fee quote содержит source head, observedAt, baseFee, blob fee, estimates и active fork. Старше двух наблюденных head — stale; sourceHead также обязан принадлежать принятой canonical ancestry. Quote из orphaned ветки недействителен независимо от возраста. При stale quote нельзя делать optimistic WAIT ради предполагаемой экономии. Требуется refresh; если refresh недоступен, BLOCKED/DEGRADED, а не беспочвенная отправка сверх caps.

Predictor EWMA alpha0.2 использует последние наблюдения fee и arrival encoded-byte rate. Horizon≤5000ms; wait step≤1000ms. Первое состояние predictor без истории использует current fee и нулевую уверенность в экономии, следовательно не инициирует ожидание ради неизвестного снижения цены. Неравномерные интервалы наблюдений учитываются при EWMA rates.

### 9.1. Точная heuristic первой версии

Все вычисления predictor — целочисленные с указанным округлением. Arrival rate обновляется по полным1000ms bins monotonic clock: `sampleRate=sum(marginalBytes новых durable accepted events за bin)` в bytes/s, `rate=floor((4*oldRate+sampleRate)/5)`. Первый bin инициализирует rate=sampleRate. Повтор bins после restart исключается persisted binId; incomplete bin не используется. Fee EWMA обновляется один раз на новый canonical observed head: для execution price и blob base fee отдельно `level=floor((4*oldLevel+observedPrice)/5)`. Первый head инициализирует level=observedPrice. После reorg состояния, обученные на orphaned heads, восстанавливаются из последнего canonical checkpoint predictor либо predictor reset и повторный warmup. До5полных rate bins и3canonical fee samples WAIT ради savings запрещен.

При process restart predictor reference implementation сбрасывает EWMA/warmup и начинает новые monotonic bins; durable acceptedAt/deadlines, DRR и денежные ledgers не сбрасываются. Это явное событие trace, одинаковое при replay. Predictor не начисляет arrivals повторно из старых bins и не разрешает savings WAIT до нового warmup.

Проверяются horizons `h∈{1000,2000,3000,4000,5000}` ms, удовлетворяющие global deadline guard. `B0` — текущая сумма marginal bytes, `L0=224+B0`. Для каждого h:

```text
Bhat(h) = min(126972-224, B0 + floor(rate*h/1000))
Lhat(h) = 224 + Bhat(h)
PexecHat = clamp(execEWMA, floor(currentExecPrice/2),
                 max(1,2*currentExecPrice))
PblobHat = clamp(blobEWMA, floor(currentBlobPrice/2),
                 max(1,2*currentBlobPrice))
GcalHat(h) = ceil(currentCalldataGasEstimate * Lhat(h) / L0)
GblobRegHat(h) = currentBlobRegistrationGasEstimate
CcalHat(h) = GcalHat(h) * PexecHat
CblobHat(h) = GblobRegHat(h) * PexecHat
             + activeForkBlobGasPerBlob * PblobHat
Chat(h) = min(costs of feasible predicted transports)
```

`ceil(a/b)=(a+b-1)//b`. Predicted transport исключается, если estimated gas превышает network cap или configured fee/budget ceilings; прогноз не разрешает будущий broadcast без новой estimateGas. Неизвестные future payload bytes не кодируются и не считаются принятыми. Calldata linear scaling — явно обозначенная эвристическая оценка, не точный EVM gas расчет; ее error проверяется в экспериментах. Выбирается h с минимальным `Chat(h)/Bhat(h)`, tie-break меньший h. Сравнение без float: savings≥5% тогда и только тогда, когда `100*Chat(h)*B0 <= 95*Cnow*Bhat(h)`, где Cnow — минимальная текущая feasible cost того же плана. При B0=0 или Cnow=0 cost-driven WAIT не выполняется. Выполняется только ближайший waitStep=min(1000,h), затем все условия проверяются заново.

Default B7 использует fixed guard2000ms. Опциональный P1 вариант `blobbus_adaptive_guard_v1` — отдельная ablation: последние200успешных monotonic signing+RPC durations, minimum20observations; guard=clamp(ceil(p95 nearest-rank),2000,5000)ms, до warmup2000. Timeouts не превращаются в успешные samples; их наличие вызывает RPC degradation gate. Основной comparator identity не меняется по ходу run.

WAIT разрешается только если одновременно:

- Нет due/guard urgent head.
- Нет принудительного flush от оператора с действующей revision.
- Queue не достигла high-watermark (по умолчанию80% global cap).
- Оценка ожидания с учетом predicted fill и fee дает минимум5% снижения cost per marginal byte на horizon.
- `now + waitStep + guard < globalMinimumEffectiveDeadline` всех eligible heads по согласованному indexed summary.
- Quote fresh, sender/budget доступны и нет состояния UNKNOWN, которое WAIT пытается скрыть.

Иначе batch отправляется сейчас, если feasible. Величина savings сравнивается на marginal encoded byte и в trace сохраняются predicted bytes/fees. Нельзя считать будущие arrivals уже гарантированными. Даже при WAIT срабатывает новый admission/head/deadline event либо timer не позже1000ms. Предсказание включения/finality не используется для dispatch SLO.

## 10. Псевдокод worker

```text
tick(trigger):
  acquire lease/fence; load durable state and active attempts
  reconcile UNKNOWN/SUBMITTED before allocating new nonce
  if sender cannot accept new attempt: return BLOCKED(SENDER_BUSY)
  snapshot = boundedQueueSnapshotWithLaneHeads()
  if snapshot.empty: return EMPTY
  quote = refreshOrLoadFreshFeeQuote()
  plan = selectNormalReserveThenEDFThenDRR(snapshot)
  if plan.events.empty:
     persistProgressOnlyCAS(plan.round, plan.earnedCredits, plan.cursors)
     return BLOCKED(SCAN_BUDGET_EXHAUSTED or PREFIX_BLOCKED)
  bytes = encodeAndCheck(plan.events)
  quotes = estimateBothTransports(bytes, activeFork)
  feasible = filterLimitsBalanceBudget(quotes)
  if none: persist BLOCKED(reason); return
  transport = chooseMinCost(feasible)
  if shouldWaitWithoutFutureInformation(...):
     persist WAIT(reason, wakeAt, discoveryCursor) without duplicate DRR credits
     return
  transaction:
     recheck queue versions, policy revision, lease fence, budget
     persist immutable plan, event reservations, ledger deltas
     reserve EOA nonce, upper fee budget
  build KZG if blob, verify locally, sign transaction
  transaction: persist exact signed bytes/hash; state=SIGNED
  broadcast persisted bytes; reconcile response safely
```

Между planning и commit возможна гонка: другой worker, fallback detection, новая policy или expired lease. Plan не «поправляется» после подписи; до SIGNED неактуальный snapshot отменяется и пересчитывается. KZG/signing не держат долгую DB transaction. Ошибки до подписи освобождают reservations; после подписи действуют правила reconciliation из раздела06.

## 11. Decision reason enum

`EMPTY`, `DEADLINE_GUARD`, `FULL_BATCH`, `EXPECTED_SAVINGS`, `NO_SAVINGS`, `QUEUE_HIGH_WATERMARK`, `OPERATOR_FLUSH`, `SENDER_BUSY`, `UNKNOWN_ATTEMPT`, `RPC_UNAVAILABLE`, `STALE_QUOTE`, `BUDGET_EXHAUSTED`, `INSUFFICIENT_BALANCE`, `GAS_CAP`, `BOTH_TRANSPORTS_INFEASIBLE`, `PREFIX_BLOCKED`, `CONFLICT`, `SCAN_BUDGET_EXHAUSTED`, `POLICY_CHANGED`, `LEASE_LOST`, `ENCODE_SIZE_MISMATCH`. Details ограничены структурированными числами/ID, без raw secret data. Любой просроченный event связывается с intervals таких причин, чтобы объяснить delay.

## 12. Требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-SCH-001 | Deadline определяется durable acceptedAt и immutable class policy snapshot | P0 | Fake producer clock, policy update |
| REQ-SCH-002 | Selection сохраняет lane prefix и propagates urgent descendant deadline к head | P0 | Interleaved lanes и urgent descendant |
| REQ-SCH-003 | Packing использует реальные ABI bytes и оба caps bytes/count | P0 | Boundary sizes, uneven payload |
| REQ-SCH-004 | Fairness entity producer; множество streams не увеличивает вес | P1 | Stream-sybil workload |
| REQ-SCH-005 | Normal reserve20% и DRR ledger реализованы с детерминированным round/cursor | P1 | Saturated urgent/normal workload |
| REQ-SCH-006 | Urgent admission имеет global/per-producer byte token bucket и не изменяет подпись | P1 | Flood, duplicate и exhausted tokens |
| REQ-SCH-007 | WAIT использует лишь past/current information, bounded horizon и deadline guard | P1 | Replay без доступа к future trace |
| REQ-SCH-008 | Transport выбирается по одинаковому event set с fork-aware gas/fees | P0 | Crossover prices, infeasible calldata |
| REQ-SCH-009 | Policy decisions, estimates, reservations и actual receipts сохраняются раздельно | P0 | Accounting replay |
| REQ-SCH-010 | Unknown/replacement не вызывает повторного credit/debit service; revert не отменяет gas expense | P0 | Timeout/fee bump/revert fault tests |
| REQ-SCH-011 | Обход bounded, cursor progresses, payload всех queued events не загружается | P1 | 100000 queue profile и starvation check |
| REQ-SCH-012 | Dispatch SLO не выдается за inclusion/finality guarantee | P0 | Metrics/UI/docs review |
| REQ-SCH-013 | Baseline и предлагаемый scheduler используют одинаковые codec, resources, workload и fee model | P1 | Benchmark manifest diff |
| REQ-SCH-014 | Fee quote старше2observed heads не используется для optimistic waiting | P0 | RPC/head staleness injection |
| REQ-SCH-015 | Immutable signed batch заменяется только fee fields на том же nonce; replan после SIGNED запрещен | P0 | Replacement payload tamper |
| REQ-SCH-016 | Отказы, pre-acceptance delay, censored deadlines и duplicate expenses включены в отчет | P1 | Перегрузка/нехватка бюджета |

Формулы метрик, workloads и статистические сравнения: [13_BENCHMARKS.md](docs/13_BENCHMARKS.md). Основы EDF/DRR, blob economics и близкие реализации перечислены в [20_SOURCES.md](docs/20_SOURCES.md); их наличие ограничивает заявление о новизне собственной политики.


---

<a id="chapter-08"></a>

# 06. Доставка, повторы, восстановление и полнота

*Модульный источник: [docs/06_DELIVERY_AND_RECOVERY.md](docs/06_DELIVERY_AND_RECOVERY.md).*


## 1. Гарантии по границам

| Граница | Гарантия R1 | Необходимые условия |
|---|---|---|
| Business update → producer outbox | Атомарность локальной транзакции | Одна транзакционная БД и durability configuration |
| Outbox → publisher | Повторяемая доставка с устойчивой identity | Producer сохраняет исходные signed bytes и повторяет до подтверждения |
| Publisher → chain | Устойчивая очередь и согласование неопределенных попыток | Доступные RPC, signer, бюджет, корректный nonce coordinator |
| Chain/archive → reader | Независимая проверка происхождения и байтов | Trusted canonicality source и доступность полного payload |
| Reader → consumer | At-least-once delivery, per-lane порядок | Lease/poll retries и сохраненные delivery state |
| Consumer → локальная бизнес-БД | Один эффект на eventId/позицию | Inbox, business update и contiguous cursor в одной транзакции |
| Consumer → внешний HTTP | Только условная идемпотентность | Downstream принимает и сохраняет стабильный idempotency key |

Нельзя объединить эти строки в универсальное «exactly-once». Сбой между внешним эффектом и локальной записью существует независимо от использования blockchain. Система документирует границу, где эффект атомарен, и не выполняет необратимые demo-действия на INCLUDED данных.

## 2. Producer outbox

### 2.1 Создание

Producer получает бизнес-команду со своим idempotency key. В локальной SQLite transaction он блокирует lane head, проверяет бизнес-переход, выделяет `sequence=lastSequence+1`, подставляет previousEventId, сериализует payload ровно один раз и вычисляет eventId. Затем записывает business row, immutable envelope fields/payload, eventId и новый lane head. Commit выполняется с WAL и durability settings из DevOps.

Подпись локальным signer может быть получена внутри короткой транзакции либо после commit для состояния `PENDING_SIGNATURE`. Reference demo использует второй вариант: digest не зависит от signature, поэтому все подписываемые bytes и позиция уже зафиксированы. Background signer подписывает **существующий** digest и делает conditional update в `READY_TO_SEND`; при crash после signing повторная подпись того же digest допустима. Приватный ключ не попадает в outbox. Нельзя после commit изменить payload или занять ту же позицию другой бизнес-командой.

### 2.2 Отправка

Worker отправляет queued positions по каждой lane последовательно. 202 означает durable accepted publisher, но не completed publication. 200 same eventId означает подтверждение того же logical event. При 429/503/transport failure используется exponential full-jitter retry: base1s, cap60s. При `PREDECESSOR_UNKNOWN` сначала восстанавливается публикация/прием predecessor; пропущенная позиция не закрывается новым sequence. `INVALID_SIGNATURE`, `DOMAIN_MISMATCH`, schema error и `SEQUENCE_CONFLICT` переводят запись в attention-required, без автоматического переподписания.

Outbox не удаляется после HTTP202. Он хранит event receipt и последующие canonical occurrences до verified finalized подтверждения или явно принятой политики хранения. После этого статус `CONFIRMED`, исходные bytes остаются доступными для аудита и восстановления R1.

### 2.3 Direct fallback

Fallback нужен при недоступности/цензуре publisher. Он использует тот же registry/domain/envelope/eventId и может собрать single-event calldata batch либо blob по той же codec. Producer платит отдельным sender account и сам управляет его durable nonce. В R1 automatic fallback включается явной versioned configuration; исходное default — manual/operator-triggered после диагностики. Direct fallback не отменяет исходный publisher tx и может привести к двум расходам. Dedup reader и consumer делает повтор безопасным для локального эффекта.

Перед fallback проверяется known canonical occurrence. Это уменьшает лишние публикации, но не закрывает race между проверкой и поздним включением исходного tx. Все оплаченные дубликаты входят в benchmark/system cost. Подписывать новое событие той же sequence для «отмены» старого запрещено.

## 3. Publisher: атомарность приема

До DB transaction проверяются body bounds, authentication, strict wire schema, domain, hash/signature и manifest. Application payload schema проверяется отдельно: genuine signed competing variant должен попасть в conflict evidence даже при бизнес-схеме INVALID. В transaction сначала сохраняется такое evidence/блокировка при authentic conflict; только для неконфликтного допустимого payload проверяются predecessor, quotas/tokens и global cap, затем записываются event, admission record, policyVersion/deadline, queue entry и lane head. Только после commit приема возвращается202. Duplicate200 означает уже существующее durable admission receipt, а не просто content row, сохраненный для evidence. Он не списывает токены/квоты и не сбрасывает acceptedAt.

Если crash произошел после commit до HTTP response, producer повторяет исходный event и получает тот же receipt. Если commit не произошел, новый retry создает единственную durable запись. Незавершенная DB transaction откатывается. Успешный ответ до WAL durability запрещен.

Подпись проверяется до создания authoritative conflict. Invalid attacker request не может заблокировать lane разрешенного producer. Для genuine conflict сохраняются обе версии/evidence, original receipt не переписывается. Возврат409 сам по себе не означает, что producer разрешено занять новую позицию и забыть конфликт.

## 4. Publish attempts и nonce

### 4.1 Автомат

```mermaid
stateDiagram-v2
  [*] --> PREPARED
  PREPARED --> CANCELLED: до durable подписи
  PREPARED --> SIGNED: bytes и hash сохранены
  SIGNED --> SUBMITTING: отправка точных bytes
  SUBMITTING --> SUBMITTED: RPC принял
  SUBMITTING --> UNKNOWN: ответ потерян
  UNKNOWN --> SUBMITTED: найден pending tx
  UNKNOWN --> INCLUDED: найден receipt
  SUBMITTED --> INCLUDED: canonical receipt
  SUBMITTED --> REPLACED: включен fee replacement
  INCLUDED --> FINALIZED: finalized ancestry
  INCLUDED --> REVERTED: receipt status 0
  REVERTED --> UNKNOWN: nonfinal receipt orphaned
  INCLUDED --> SUBMITTED: nonfinal reorg, tx pending
  INCLUDED --> UNKNOWN: nonfinal reorg, статус неизвестен
```

Диаграмма упрощает receipt branch: при получении status0 coordinator сохраняет receipt и переводит в REVERTED в одной обработке, без пользовательского объявления «успешно included». FINALIZED относится к успешной tx; финальность reverted receipt хранится отдельными receipt fields. Nonfinal REVERTED не terminal: при orphan receipt он переходит в UNKNOWN, затем при нахождении pending tx в SUBMITTED. REPLACED обозначает связь старого hash с fee replacement того же logical attempt, а не новый event set.

Reference R1 сохраняет event reservations и service credits nonfinal reverted попытки до финальности ее receipt. Только finalized revert возвращает события в очередь и компенсирует service debit; gas expense при этом остается. Это намеренно увеличивает recovery delay, зато исключает двойное владение событиями при reorg reverted tx. До финальности actual cost показывается как provisional canonical observation, денежная upper reservation сохраняется. Finalized receipt превращает reservation в окончательный actual debit. Orphan provisional receipt не является расходом canonical chain; его observation остается в audit, а attempt продолжает reconciliation. Следующий nonce допускается после canonical mined receipt любого status, но только для других eligible events и при доступном бюджете; прежняя nonce family при reorg снова может заблокировать последующие.

### 4.2 До отправки

Transaction DB atomically резервирует EOA nonce, immutable batch bytes/hash, transport, eventIds, верхнюю сумму budget и ledger deltas. KZG/signing выполняются вне длительной DB transaction. После signing точные serialized network bytes, tx hash, sender, nonce, fees и blob material сохраняются durable. Только затем разрешен RPC send.

Reference R1 имеет максимум одну nonce family без canonical mined receipt на publisher EOA; fee replacement hashes одной family не считаются разными nonce. Это снижает throughput ceiling, но делает nonce recovery однозначным. После INCLUDED либо canonical REVERTED receipt допускается следующий nonce, не ожидая финальности; reservations предыдущей family остаются согласно правилу выше. Reorg обязательно обрабатывается reconciler. Масштабирование несколькими EOA — P2/ADR, чтобы не менять fairness и бюджет молча.

Lease и fence защищают DB writes, но не отзывают ранее сохраненный signed tx. Старый worker после паузы все еще может отправить те же bytes. Поэтому все workers обязаны использовать один immutable signed attempt; безопасный повтор тех же bytes возможен, создание иного batch на том же nonce — нет.

### 4.3 UNKNOWN

Timeout, reset connection, ambiguous provider error или crash после send означают UNKNOWN. Reconciler:

1. Запрашивает receipt по каждому известному hash fee lineage и проверяет block ancestry.
2. Проверяет доступность tx by hash и account latest/pending nonce на выбранном source.
3. Если canonical successful receipt найден, фиксирует actual fee, occurrence и INCLUDED/FINALIZED.
4. Если tx pending, сохраняет SUBMITTED; при разрешенной fee policy готовит replacement тех же bytes/context/nonce.
5. Если tx не найден и nonce не consumed, допускает повтор **тех же signed bytes**; отсутствие в одном mempool не доказывает, что tx нигде не существует.
6. Если nonce уже consumed неизвестной транзакцией, останавливает sender (`UNEXPECTED_NONCE_CONSUMED`), собирает chain evidence; автоматическое освобождение events и повтор на новом nonce запрещены до выяснения.
7. Если chain/RPC противоречивы, остается UNKNOWN/DEGRADED; это видно в UI и metrics.

`eth_getTransactionCount(...,"pending")` — наблюдение конкретного RPC, не доказательство глобального mempool. Установка `nonce=latest` без сопоставления durable attempts запрещена. Новый tx cancel-to-self не поддерживается R1. CANCELLED возможен только PREPARED до durable SIGNED. Восстановление БД из старого backup не позволяет немедленно отправлять транзакции: сначала сопоставляются account nonce, archived signed attempts и chain receipts.

### 4.4 Replacement

Разрешены изменения только maxFeePerGas, maxPriorityFeePerGas, maxFeePerBlobGas. GasLimit, destination, value0, nonce, batch calldata, blob bytes/commitment, versioned hashes и event set неизменны. Tx hash меняется и попадает в одну replacement lineage. Изменение gasLimit или cancel transaction требует будущего отдельного ADR и не входит в R1.

При включении одной версии остальные считаются superseded после проверки canonicality. Budget delta пересчитывается на верхнюю резервируемую цену; actual cost берется только из реально mined tx. Если какой-либо branch orphaned, refund не производится на основании UI без reconciliation. Одновременно возможный direct fallback другого sender учитывается отдельным paid occurrence.

## 5. Reader pipeline

### 5.1 Scan

Reader начинает с `firstScanBlock` deployment manifest. Он читает bounded log ranges, проверяет blockHash/parentHash и durable записывает найденные logs, occurrence identities и scan cursor в одной transaction. Тяжелая загрузка blobs и decode выполняются асинхронно. Scan cursor означает «диапазон просмотрен и work items сохранены», а не «все payload доступны».

При provider range limit scanner уменьшает размер запроса; при retry не пропускает диапазон. Финальные scan ranges и unsettled recent block window ведутся отдельно. `finalized` tag предпочтителен; фиксированные N confirmations не подменяют finalized без отдельного явно названного devnet-mode. Если finality source недоступен, verified included data можно показывать, но необратимая demo delivery ждет finality.

### 5.2 Retrieval

Порядок источников configurable: локально проверенный cache, настроенный CL/EL retrieval adapter, immutable S3 archive, дополнительный archive provider. Для каждого attempt сохраняется source, time, результат, observed digest и error code. Blob transport retrieval учитывает active fork; нельзя считать, что любой узел держит полный blob. Истечение сетевого retention не делает событие ложным: availability=UNAVAILABLE до успешного archive recovery.

Publisher старается архивировать исходный full blob до/сразу после broadcast. Reader независимо архивирует проверенные данные и evidence. Ошибка archive при наличии полного локального blob не теряет bytes: durable retry item сохраняется. Если authoritative published blob никто не сохранил и сетевой retrieval уже невозможен, система честно показывает необратимый gap в recoverable range.

### 5.3 Verify и assemble

Проверяются transaction/log binding, KZG/hash, frame/ABI/context, затем signature/schema/authorization каждого record. Поля logical event и physical occurrence раздельны. Reader не доверяет publisher result cache. Valid event, найденный в нескольких tx, хранится один раз с несколькими occurrences. Orphaned occurrence не удаляет проверенный payload и не делает подпись invalid.

Для lane сохраняется graph по sequence/previousEventId и отдельный contiguous verified canonical prefix. Если есть ambiguity/conflict, delivery блокируется с первого спорного места. Данные до спора доступны как historical, но UI помечает affected lane. Независимые lane продолжают работу. Missing predecessor отличается от malformed predecessor, conflict и unavailable bytes; retries у них разные.

### 5.4 Reorg

На новом head сверяются parent links. При расхождении scanner находит общий предок в пределах сохраненной ancestry и помечает старые nonfinal occurrences ORPHANED. Scan cursor возвращается к общей точке; replay идемпотентен. Derived best occurrence и availability пересчитываются, payload остается.

Если nonfinal event показывался UI, отправляется hint о смене chain state. Default consumer его не применял. Если пользователь отдельно включил preview, preview projection должна быть обратимой и не смешиваться с finalized business data; production irreversible handlers на preview запрещены. Deep reorg, пересекающий declared finalized boundary, вызывает HALT и incident, а не автоматическое переписывание уже примененной истории.

## 6. Delivery, lease и ACK

R1 subscription start mode — `earliest`; произвольный импорт cursor не поддерживается. Подписка фиксирует app/streams/allowed policy. Handler version принадлежит consumer release и application audit, может измениться перед DLQ replay без изменения исходного события; она не является неподдерживаемым write field subscription API. Для каждой lane допускается одна активная delivery; разные lane обрабатываются параллельно. Delivery event должен быть VALID, authorized, AVAILABLE, иметь FINALIZED canonical occurrence и следующий contiguous sequence после remote ACK cursor.

Lease default30000ms. Poll transaction выбирает eligible head, создает deliveryId, lease token/generation и expiresAt. Two concurrent workers не должны получить два действующих lease одного lane; после expiry повторная доставка допустима. Fence не дает старому worker подтвердить новый lease, но не способен отменить уже выполненную внешнюю операцию.

Consumer алгоритм:

```text
poll lease
verify envelope/domain against local manifest
begin local transaction
  lock local subscription+lane cursor
  if inbox contains eventId:
      verify same position; no business mutation
  else:
      require sequence == cursor+1 and previousEventId == lastEventId
      require position not occupied by another eventId
      run deterministic business handler in this DB transaction
      insert inbox(subscriptionId,eventId,laneId,sequence,resultDigest)
      update business projection and contiguous cursor
commit local transaction
ACK route(deliveryId), body {leaseToken, localCommitId}
```

Network ACK не включается в локальную DB transaction. EventId/lane/sequence берутся сервером из durable deliveryId; ACK body не позволяет клиенту переопределить позицию. localCommitId — сохраненный consumer receipt/audit reference, не доказательство произвольного внешнего эффекта. Если crash после business commit до ACK, redelivery читает inbox и выполняет no-op, затем ACK. Если crash до commit, local changes rollback, handler повторяется. ACK старой lease получает409. Повтор ранее принятого ACK получает200 и не повторяет cursor mutation. Reader ACK cursor — remote delivery progress; consumer cursor — факт локального применения. Это разные сущности, оба не равны chain scan cursor.

## 7. Retry, DLQ и backpressure

Transient handler error откатывает local transaction, увеличивает persisted attempt и переводит event в RETRY. Полный jitter с1s до60s. После10 unsuccessful deliveries — DLQ. Ни RETRY, ни DLQ не продвигают contiguous cursor. Следующие события этой lane блокируются, независимые lane продолжаются.

Replay DLQ сохраняет eventId, lane/sequence и payload, создает новую replay generation/attempt budget и audit reason. Operator не может отредактировать signed payload и назвать его replay. Если бизнес-правило было ошибочным, исправляется handler version, затем повторяется исходное событие. Удаление inbox ради повторного внешнего эффекта запрещено без отдельной миграции/процедуры приложения за пределами автоматического CLI.

Slow consumer не создает неограниченный memory buffer. Delivery poll bounded, SSE buffer≤1000 hints с disconnect slow client. Backlog хранится в durable DB. Intake global100000/per-producer5000 cap; overload возвращает503/429 с machine-readable code. API не принимает событие лишь для улучшения observed acceptance stats, если не может сохранить его надежно.

## 8. Checkpoints и backfill

Producer checkpoint — самостоятельная подпись заявленного prefix. Reader хранит occurrence и текущий verification state. SATISFIED устанавливается только после finalized checkpoint и наличия всех событий1..lastSequence с совпадающей hash chain и lastEventId; каждое событие authorized/VALID/AVAILABLE с canonical FINALIZED occurrence, как точно определено в03. Consumer может дополнительно подтвердить local applied bound, но это иной статус и не переносится автоматически из reader.

Backfill job имеет фиксированные network/registry/block range/app filters, source policy, jobId, durable cursor и cancellation status. Он повторяет тот же verifier, не загружает события напрямую в consumer business tables. Existing eventId merges occurrences; late predecessor разблокирует lane. Отсутствующие archive objects фиксируются в report, job не объявляется COMPLETE без отдельного `completed_with_gaps` outcome и списка missing evidence.

Нельзя доказать глобальную полноту наблюдением последнего sequence без подписи producer и полного prefix. Checkpoint не доказывает, что producer не подписал скрытый конфликт. При обнаружении нового конфликтующего evidence previously satisfied checkpoint может стать disputed; аудит сохраняет историю переходов.

## 9. Восстановление окружения

### Crash без потери DB

При старте проверяются migrations/config/manifest, durable signed attempts и expired leases. Publisher сначала reconciles chain state, затем принимает новые отправки. Reader replay последних uncertain blocks и fetch retries. Consumer освобождает истекшие локальные worker locks, но не удаляет inbox/cursor. На исправной инфраструктуре целевой restart-to-processing≤60s.

### Потеря reader DB

Создать пустую БД с approved manifest, scan от deployment block, восстановить bytes из chain/archive, повторить verification. Сравнить normalized event set, lane conflicts и checkpoint states с reference snapshot. Publisher DB недоступна. Consumer local inbox может сохраниться и защитить от повторов; для полностью нового consumer business projection replay начинается с genesis. В отчете различаются время сканирования и время application replay.

### Потеря consumer DB

Восстановить согласованную backup business+inbox+cursor либо полностью пересоздать локальную проекцию из истории. Нельзя восстановить только cursor без business state. Для внешнего side-effect система должна опираться на устойчивый downstream idempotency ledger, иначе повторное применение нельзя объявлять безопасным.

### Потеря publisher DB

Восстановить backup и archived signed attempts, остановить signer/broadcast, сверить account nonce/receipts и проверить producer outboxes. При недостающих signed attempts sender блокируется до анализа. Producer повторяет исходные eventIds. Создание нового publisher EOA возможно только отдельной операторской процедурой; оно не отменяет tx старого ключа и не позволяет обещать отсутствие duplicate expenses.

## 10. Требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-REL-001 | Producer business и immutable outbox фиксируются атомарно, sequence не переиспользуется для другого digest | P0 | Crash до/после commit/sign |
| REQ-REL-002 | Intake202 возвращается после durable commit; duplicate200 сохраняет receipt и deadline | P0 | Response loss и concurrent duplicate |
| REQ-REL-003 | Signed raw transaction и nonce durable до первого broadcast | P0 | Crash на каждой границе отправки |
| REQ-REL-004 | Timeout означает UNKNOWN; неизвестный consumed nonce блокирует sender | P0 | Lost response, чужой tx nonce |
| REQ-REL-005 | Fee replacement сохраняет bytes/context/nonce/event set и общую lineage | P0 | Tampered replacement и late original inclusion |
| REQ-REL-006 | Direct fallback сохраняет identity и допускает accounting нескольких оплаченных публикаций | P0 | Late publisher + producer fallback |
| REQ-REL-007 | Scan cursor, verification coverage, remote ACK и local applied cursor раздельны | P0 | Async retrieval и restart |
| REQ-REL-008 | Consumer inbox, position uniqueness, business effect и contiguous cursor атомарны | P0 | Commit/ACK fault injection |
| REQ-REL-009 | В R1 irreversible demo handlers получают только finalized+available+valid+authorized contiguous events | P0 | Included preview, unavailable data |
| REQ-REL-010 | Retry/DLQ не пропускают lane position; replay сохраняет payload/eventId | P0 | Poison event, replay, slow consumer |
| REQ-REL-011 | Nonfinal reorg orphaned occurrences, finalized conflict HALT, evidence не удаляется | P0 | Controlled reorg/finality contradiction |
| REQ-REL-012 | Reader с пустой БД восстанавливается без publisher state; gaps указываются явно | P0 | Independent restore и missing archive |
| REQ-REL-013 | Checkpoint completeness заявляется только после проверки полного подписанного prefix | P1 | False bound, compatible old checkpoint |
| REQ-REL-014 | External HTTP effect требует проверенного downstream idempotency либо не заявляет exactly-once | P0 | Commit/send ambiguity scenario |
| REQ-REL-015 | DR recovery не отправляет tx до reconciliation восстановленных nonce/attempts | P1 | Stale backup + later mined tx |
| REQ-REL-016 | Удаление данных не скрывает disputed events, paid attempts и failure evidence | P0 | Retention/audit review |

Детали хранения: [07_DATA_MODEL.md](docs/07_DATA_MODEL.md). HTTP/SDK: [08_API.md](docs/08_API.md), [09_SERVICES_AND_SDK.md](docs/09_SERVICES_AND_SDK.md). Операционные шаги: [15_RUNBOOKS.md](docs/15_RUNBOOKS.md).


---

<a id="chapter-09"></a>

# 07. Модель данных, транзакции и миграции

*Модульный источник: [docs/07_DATA_MODEL.md](docs/07_DATA_MODEL.md).*


Версия: **1.1.0**. Статус: нормативное ТЗ будущей реализации BB-1. Общие определения: [SPEC_BASELINE](SPEC_BASELINE.md). Смежные разделы: [протокол](docs/03_PROTOCOL.md), [доставка и восстановление](docs/06_DELIVERY_AND_RECOVERY.md), [API](docs/08_API.md), [сервисы и SDK](docs/09_SERVICES_AND_SDK.md), [безопасность](docs/10_SECURITY.md), [эксплуатация](docs/14_DEVOPS.md).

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

`lane_pk` — внутренний UUID конкретного сервиса. Переносимый `laneId` хранится дополнительно как `lane_id bb_bytes32` и вычисляется единственным protocol codec: `keccak256(abi.encode(chainId,registry,appId,producer,uint64(producerEpoch),streamId))`. Между сервисами передаются этот laneId и полный `LaneKey`; нельзя сравнивать внутренние UUID разных сервисов. Формулы laneId/eventId/schemaId определены [03_PROTOCOL](docs/03_PROTOCOL.md); SQL не реализует собственную замену codec/EIP-712. SchemaId — keccak256 exact UTF-8 schema bytes с LF, завершающим LF и без BOM; manifest также хранит SHA-256 исходного файла.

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

Фиксация `batch + members + queue reservations + credit reservations + budget reservation` атомарна. `attribution_bytes` распределяет фактический размер batch детерминированно; сумма равна byte_length и включает fixed header224 bytes. Это attribution расходов/отчетности, не DRR debit. Для fairness `service_debit_bytes = 544 + pad32(payloadLength)`; DRR резервируется/списывается только для normal-selected records. Urgent EDF учитывается отдельным `urgent_served_bytes` ledger. Алгоритмы и conservation задает [05_SCHEDULER](docs/05_SCHEDULER.md). Пустой tick не кодирует batch: credit/round/cursor могут обновиться отдельным progress-only CAS; WAIT не начисляет credit второй раз. Один event не может иметь две активные queue reservations; это частичный UNIQUE по eventId для reservation status=ACTIVE. После UNKNOWN reservation сохраняется.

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

Control хранит `operations(id, principal_id, actor_id, action, request_digest, idempotency_key, status, result_ref, failure_code, created_at, updated_at)`, UNIQUE(principal_id,action,idempotency_key). Изменение управляющего состояния и фиксация operation/outbox должны быть атомарны. Переходы operation: PENDING→RUNNING→SUCCEEDED/FAILED; timeout HTTP не меняет статус на FAILED. Worker повторяет эффект по operationId. Аудит содержит actor из проверенного server principal, а не из пользовательского заголовка. Полные контракты — [08_API](docs/08_API.md).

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
| REQ-DATA-024 | Проверять восстановление всех подписанных полей и индексов после backup restore | P1 | Отдельное DR-учение по [14_DEVOPS](docs/14_DEVOPS.md) |

## 7.12. Дополнительные mutable сущности

Полная модель JobDraft и bb_cloud задана [главой24](docs/24_LOCAL_CRUD_AND_CLOUD.md). Это нормативное продолжение модели, не замена таблиц publisher/reader/consumer. В producer SQLite добавить job_drafts, job_identity_reservations, job_command_receipts, job_draft_audit и bounded metadata list snapshots. Publish использует ту же BEGIN IMMEDIATE transaction, что business_entities/outbox/producer_lanes, включая frozen draft state и receipt. Никаких cross-DB commits в этом workflow.

Mutable DRAFT допускает физическое удаление через UI/API; PUBLISHED и исходная immutable history защищены. Для облачных mutable profile/view/note используются отдельные revision/receipts/audit, constraints/RLS и indexes по24.5. Foreign key между local control user и remote profile отсутствует; server auth проверяет local identity, provisioning связывает стабильный UUID. Live cloud lists явно документированы отдельно от snapshot event API; не применять их к научному расчёту на меняющихся страницах.

Каскадное удаление от drafts/views/notes к events/outbox/inbox/occurrences/benchmark runs запрещено. Backup/restore проверяет обе базы отдельно и соответствие identity mapping; наличие облачных notes не закрывает восстановление reader.

Реестр reader `delivery_replays` связывает команду с actor/key, подпиской, доставкой и фактическим поколением DLQ. Nullable `requested_generation` хранит переданное клиентом предусловие. Миграция сохраняет NULL у старых команд. Отдельный unique index запрещает две незавершённые команды для одной доставки. Worker фиксирует результат операции и аудит выдачи нового поколения одной транзакцией.


---

<a id="chapter-10"></a>

# 08. HTTP API, DTO, ошибки и административные операции

*Модульный источник: [docs/08_API.md](docs/08_API.md).*


Версия: **1.1.0**. Это контракт будущей реализации. Он дополняет [baseline](SPEC_BASELINE.md), [протокол](docs/03_PROTOCOL.md), [модель данных](docs/07_DATA_MODEL.md), [SDK](docs/09_SERVICES_AND_SDK.md), [security](docs/10_SECURITY.md) и [UI](docs/11_UI.md). Указанные пути относительны к настроенным `publisherBaseUrl` и `readerBaseUrl`; никакой адрес развернутого сервиса в ТЗ не заявляется.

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

Переносимый `LaneKey` имеет шесть полей: `chainId`, `registry`, `appId`, `producer`, `producerEpoch`, `streamId` с типами выше. `laneId` — bytes32 по формуле [03_PROTOCOL](docs/03_PROTOCOL.md). Внутренние PostgreSQL UUID lane не выходят в API.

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

Эти routes принадлежат dashboard на том же origin, префикс `/bff/v1`; они используют server session, а не producer API key. Правила cookie/CSRF/Argon2id — [10_SECURITY](docs/10_SECURITY.md). Responses всегда no-store; auth bodies и cookie полностью redacted. Cookie `__Host-bb_session` Secure/HttpOnly/SameSite=Strict/Path=/ без Domain применяется в production; local-demo исключение строго явно настроено.

| Endpoint | Request | Response / ограничения |
|---|---|---|
| `POST /bff/v1/auth/login` | `{login,password}` | 200 SessionView + Set-Cookie; Origin/rate limit; новая session identity |
| `GET /bff/v1/auth/session` | Cookie | 200 SessionView либо401; обновляет idle expiry в пределах absolute expiry |
| `POST /bff/v1/auth/logout` | `{}` + CSRF header | 204 после server revoke и clearing cookie; повтор безопасен |
| `POST /bff/v1/auth/password` | `{currentPassword,newPassword}` + CSRF | 204 после update и revoke всех sessions; требуется новый login |

Login — normalized ASCII3..64 `[a-z0-9._-]`; password вводится как есть без незаметной Unicode normalization/trimming. Для нового пароля проектный минимум12 characters, максимум1024 UTF-8 bytes; параметры Argon2id фиксирует security configuration. Ошибка login всегда401 INVALID_CREDENTIALS без различия «пользователь отсутствует/неверный пароль». Login требует проверенного Origin, но еще не имеет session-bound CSRF token; subsequent mutations требуют `X-CSRF-Token` и Origin. CSRF token возвращается только в SessionView текущему пользователю и хранится browser только в памяти.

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

Export POST из основной таблицы дополнительно принимает optional `includePayload` (default false). Для true обязательны payload:read и audit; соответствующий artifact отмечается requiresPayloadScope=true, и его последующее скачивание снова проверяет этот scope. Default research/support bundle содержит параметры, IDs, агрегаты и sanitized traces, без keys, cookies, raw signed tx или пользовательских payload. Контракт воспроизводимости и обязательный состав research bundle определяет [13_BENCHMARKS](docs/13_BENCHMARKS.md).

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

Нормативные endpoint/body/status/error/role contracts находятся в [24.4–24.6](docs/24_LOCAL_CRUD_AND_CLOUD.md). Они входят в общий OpenAPI и typed SDK; документация API не может ограничиваться исходными event/control routes.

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

Сетевой исполнитель использует реальный production publisher B7 и независимый reader. `applied: null` прямо обозначает отсутствие наблюдения consumer. Полный расход относится к выделенному payer в окне; дополнительный трафик этого payer исключает утверждение о точной стоимости выбранного workload. Настройка, команды подготовки и границы измерения приведены в [NETWORK_BENCHMARKS.md](apps/dashboard/NETWORK_BENCHMARKS.md), research CLI — в [README runner](apps/benchmark-runner/README.md).

## 8.13. Первоначальная настройка администратора

| Endpoint | Контракт |
|---|---|
| `GET /bff/v1/auth/setup` | Публичный no-store статус `REQUIRED`, `COMPLETE` или `DISABLED` и `canEnablePublishing`. Не возвращает код, имена существующих пользователей или конфигурационные секреты. |
| `POST /bff/v1/auth/setup` | Только до первого owner, точный Origin и 256-bit setup code. Строгий DTO `{setupCode, login, displayName, password, allowPublishing}`; 201 `{created:true, login, requestId}`. Роль, app/scopes и lanes задаёт сервер. |

Неверный код даёт 403 `SETUP_CODE_INVALID`; существующий владелец — 409 `OWNER_EXISTS`; отключённый web bootstrap — 503 `SETUP_DISABLED`; превышение лимита — 429 `LOGIN_RATE_LIMITED`. Неверный DTO и лишние поля отклоняются. До password hashing применяются постоянные rate limits и constant-time code comparison. Отдельной HTTP-команды восстановления владельца нет. CLI и HTTP bootstrap используют одну DB lock и append-only `BOOTSTRAP_OWNER` audit. После 201 интерфейс вызывает обычный `/auth/login`; создание owner не выдаёт браузеру особую сессию и не обходит cookie/CSRF правила. При неизвестном исходе клиент предлагает обычный вход, сохраняя введённый логин, без автоматического повторного создания.

`BB_SETUP_KEY_FILE` — закрытый серверный файл кода; локальный launcher создаёт его атомарно. `make setup-code` раскрывает код только явному локальному оператору и только пока owner отсутствует. Лог обычного запуска и публичный статус кода не содержат.


---

<a id="chapter-11"></a>

# 09. Сервисы, worker interfaces и SDK

*Модульный источник: [docs/09_SERVICES_AND_SDK.md](docs/09_SERVICES_AND_SDK.md).*


Версия: **1.1.0**. Документ определяет ответственность модулей и контракты их реализации. Существование готовой библиотеки или работающего SDK не заявляется. Основание: [архитектура](docs/02_ARCHITECTURE.md), [протокол](docs/03_PROTOCOL.md), [scheduler](docs/05_SCHEDULER.md), [надежность](docs/06_DELIVERY_AND_RECOVERY.md), [данные](docs/07_DATA_MODEL.md), [API](docs/08_API.md). Точный список версий Node.js/TypeScript/viem/c-kzg/Fastify и image digests фиксируется на M0 после проверки совместимости.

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

`BatchPlan` не передается producer и не переиспользуется после STALE без повторной оценки. Urgent EDF bytes учитываются отдельно; DRR deficit списывается только за normal-selected bytes, без скрытого неограниченного отрицательного долга. Urgent admission token defaults: producer8192bytes/s burst32768; global16384bytes/s burst126972. Charges применяются только к новому durable class1 event; duplicate не расходует tokens. Размер charge и conservation задает [05_SCHEDULER](docs/05_SCHEDULER.md).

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

`HeaderScanner` проверяет block parent continuity и сохраняет registry logs/receipts в bounded ranges. `RetrievalWorker` получает calldata/full blob из объявленного источника или независимого архива. `BatchVerifier` проверяет контекст, canonical ABI/frame, KZG и каждую запись. `LaneProjector` достраивает prefix, gaps, authentic conflict. `FinalityTracker` повышает occurrences по доверенному finalized anchor. `DeliveryWorker` выдает только подходящие lane heads. `CheckpointEvaluator` проверяет signed checkpoint относительно восстановленной цепочки. Все jobs идемпотентны; unique identities заданы [07_DATA_MODEL](docs/07_DATA_MODEL.md).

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

SDK не может гарантировать локальную атомарность, если handler открыл другой connection, выполнил HTTP-вызов или закоммитил собственную транзакцию. Поэтому transaction-bound repository — обязательный контракт adapter, а documentation показывает корректный пример business SQL и отдельный external-effect outbox. Никакая опция `autoAckBeforeHandler` не предоставляется. [Пример SQLite и проверка потери ответа HTTP-приёмника](apps/demo-consumer/examples/README.md).

В TypeScript SDK `ConsumerRunner.tick()` принимает обработчик через параметры конструктора. В SQLite-адаптере проверка позиции и вставка inbox объединены в `stage` под одним writer lock. Handler получает `tx.business` и `enqueueExternalEffect`; продвижение cursor и создание ACK intent выполняет runner. Зарегистрированные SQL-запросы, запуск и обновление существующей базы описаны в [инструкции consumer](apps/demo-consumer/README.md#подключение-прикладного-обработчика).

Работа разных lane допускает bounded concurrency, но запись SQLite сериализуется. Проверка/parse выполняются до транзакции, внутри нее нет сетевых операций. `maxParallelLanes` задается явно и не должен превышать capacity local store/lease; SDK ограничивает общее in-flight число и не poll-ит новые deliveries, когда capacity занята. Одна длинная handler operation не должна блокировать event loop так, чтобы терялись все leases.

DLQ является серверным durable состоянием. SDK показывает failure reason/requestId, сохраняет локальные diagnostic references и не переходит к следующей sequence. Replay того же event после исправления handler использует новый lease/generation, но прежний eventId и те же уникальные inbox constraints. Local DB restore старее remote ACK требует восстановления согласованной пары business/inbox/cursor и отдельной subscription/replay-процедуры; молчаливое доверие remote cursor вместо утраченного business state запрещено.

## 9.9. Worker lifecycle, остановка и расширение

Каждый executable использует общий lifecycle: validate config → connect DB → проверить schema/migration version → проверить manifest/capabilities → запустить recovery/reconciliation → READY → начать claims. `start` не мигрирует production schema автоматически. Readiness не выдается до восстановления незавершенных durable attempts.

При SIGTERM: снять readiness, остановить новые HTTP write admissions/claims, завершить короткие локальные транзакции, сохранить/release только неотправленные reservations по допустимому автомату, прекратить новые sends, flush bounded logs/metrics, закрыть connections. Signed/UNKNOWN attempts не cancel-ятся для красивого shutdown. Consumer прекращает poll, дает handler завершить текущую транзакцию в пределах shutdown deadline; незавершенная transaction откатывается, committed ACK intents остаются. Grace period задается config и меньше orchestrator kill timeout.

После restart worker сначала читает свои durable claims. Expired DB leases возвращаются в обработку с новым fencing token. Состояния SUBMITTING после crash переводятся на reconciliation, а не на новый payload. Непрерывность lane/projector можно перестроить; cryptographic evidence и raw signed transactions нельзя «перегенерировать примерно».

Расширение transport, multi-network, online rotation, BAM adapter, light-client proofs и поддержка internal registry calls требуют отдельного ADR и fixture suite. Они не добавляются скрытой настройкой, которая меняет digest либо semantics текущего BB-1. Новый handler schema регистрируется новым schemaId и manifest revision в предусмотренном релизном процессе.

## 9.10. BFF/control client interfaces

Dashboard BFF держит sessions на сервере, выполняет Origin/CSRF и передает проверенный principal в authorization service. Browser bundle не импортирует producer signer, transaction signer, DB repositories или service API key. UI использует generated metadata/content types из [08_API](docs/08_API.md); отдельное чтение payload требует явного scoped запроса.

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

SDK считается готовым при наличии API reference, generated types, runnable producer/consumer examples, SQLite adapters, documented transaction contract, error/retry matrix и проверки полного демонстрационного пути из [16_ACCEPTANCE](docs/16_ACCEPTANCE.md). Пример должен реально осуществлять durable outbox/inbox, а не заменять их массивом в памяти. Исходники и exact package versions входят в будущий release manifest.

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


---

<a id="chapter-12"></a>

# 10. Безопасность и модель доверия

*Модульный источник: [docs/10_SECURITY.md](docs/10_SECURITY.md).*


**Версия:** 1.1.0. **Область:** профиль BB-1, P0 и полный исследовательский релиз R1. Документ задает требования будущей реализации. Все числовые ограничения ниже — проектные настройки; результаты проверки должны появиться в отчете приемки. Общие криптографические форматы и состояния определены в [SPEC_BASELINE.md](SPEC_BASELINE.md).

Подписанные Checkpoint и доказанная полнота до них относятся к P1. Общие требования безопасности P0 проверяются на событиях и фиксированном finalized recovery range; наличие упоминания Checkpoint в описании полной модели не делает этот механизм обязательным для MVP.

## 10.1. Защищаемые свойства и пределы обещаний

BlobBus должен сохранять происхождение события, обнаруживать изменение байтов, отличать повтор от конфликта позиции, восстанавливать последовательность внутри lane и не применять неподтвержденные данные как окончательные. При отказах требуется сохранить уже подтвержденную запись в локальной БД в пределах принятой crash-модели и не превратить неопределенный результат отправки в повторный бизнес-эффект.

Ни подпись, ни публикация в Ethereum не удостоверяют истинность прикладных данных. В частности, подписанный результат GPU-вычисления не доказывает корректность вычисления. Открытая публикация не предоставляет конфиденциальность payload: в демонстрационных наборах запрещены секреты, учетные данные и реальные персональные данные. Прикладное шифрование payload, ротация участников онлайн и удаление данных из блокчейна не входят в R1.

EIP-712 определяет типизированное хеширование и разделение доменов, но прямо не предоставляет replay protection. Поэтому защита BB-1 дополнительно опирается на домен, lane, последовательность, previousEventId, уникальные ограничения и локальный inbox. [Источник: EIP-712](https://eips.ethereum.org/EIPS/eip-712).

Система доверяет выбранному источнику canonicality: явно закрепленному RPC либо собственным EL+CL. Сравнение нескольких RPC полезно для обнаружения расхождений, но не превращается в самостоятельное доказательство консенсуса. Доступность исторического blob обеспечивается проектным архивом и проверяется отдельно от финальности блока.

## 10.2. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-SEC-001 | Все границы доверия из §10.3 реализовать с независимой валидацией входа; metadata publisher и archive не считать доказательством | P0 | Интеграционные подмены на каждой границе |
| REQ-SEC-002 | Проверять точный EIP-712 domain, digest, low-s подпись и разрешенный producer/epoch до допуска к применению | P0 | Негативные криптографические векторы |
| REQ-SEC-003 | Разделить producer signer, publisher transaction signer и учетные данные API/оператора | P0 | Проверка конфигурации, прав и отсутствия producer key у publisher |
| REQ-SEC-004 | Реализовать RBAC и ограничения app/producer на сервере по матрице §10.4 | P0 | Негативные API-тесты каждой роли |
| REQ-SEC-005 | API keys создавать с 256 битами случайного секрета, хранить только проверочное значение, поддержать отзыв и audit | P0 | Проверка формата, БД, отзыва и логов |
| REQ-SEC-006 | Dashboard применять серверные BFF sessions, защиту CSRF и правила cookie из §10.5 | P0 | Browser/API-тесты session fixation, logout, cross-origin write |
| REQ-SEC-007 | Manifest разрешенных identity/epochs фиксировать в релизной конфигурации; любое изменение сохраняет предыдущий manifest и процедуру перехода | P0 | Попытка незаметной замены identity при рестарте |
| REQ-SEC-008 | Контракт, bytecode hash, chainId, deployment block и active fork сверять до разрешения публикации | P0 | Несовпадение конфигурации с RPC |
| REQ-SEC-009 | До дорогих операций применять ограничения размера, схемы, очередей и параллелизма | P0 | Проверка максимума и значения maximum+1 |
| REQ-SEC-010 | Decoder выполнять с ограниченными allocation/depth/count; malformed batch не обрушает reader | P0 | Fuzz corpus и oversized ABI offsets |
| REQ-SEC-011 | Разделить права publisher, reader, control и consumer; reader не получает учетные данные publisher БД | P0 | Проверка SQL grants и network policies |
| REQ-SEC-012 | KZG и подписи проверять закрепленными библиотеками; trusted setup загружать из проверенного артефакта по checksum | P0 | Golden vectors, испорченный setup, startup failure |
| REQ-SEC-013 | Архивное чтение всегда повторяет проверку целостности и привязки к chain occurrence | P0 | Подмена blob, metadata, hash и object key |
| REQ-SEC-014 | Не журналировать секреты, authorization headers, session tokens, raw signed transactions и payload | P0 | Redaction-тесты всех error paths |
| REQ-SEC-015 | Любое изменяющее операционное действие фиксировать с actor, причиной, версией, результатом и requestId | P0 | Проверка audit до и после частичного сбоя |
| REQ-SEC-016 | Секреты, admin endpoints и metrics не публиковать в открытой сети; demo exceptions явно ограничить локальным профилем | P0 | Запуск prod-like с demo auth и port scan стенда |
| REQ-SEC-017 | Остановить опасные действия при неопределенной canonicality, конфликте финальности или signer/config mismatch | P0 | Fault injection; проверка запрета подписи и применения |
| REQ-SEC-018 | Ограничить исходящие URL конфигурацией; пользовательский payload не является адресом RPC, callback или archive endpoint | P0 | SSRF/path traversal/redirect сценарии |
| REQ-SEC-019 | Перед R1 проверить dependency/secret/container scans и критические ручные сценарии §10.10 | P1 | Версионированный security evidence bundle |
| REQ-SEC-020 | Скомпрометированный ключ выводить из эксплуатации по runbook с сохранением evidence; историческую подпись не объявлять автоматически достоверной по createdAtMs | P1 | Учение по компрометации ключа |

## 10.3. Границы доверия и угрозы

| Граница / актив | Недоверенная сторона или отказ | Обязательный контроль | Сохраняемый остаточный риск |
|---|---|---|---|
| Producer → publisher API | Поддельная identity, чужой appId, повтор, конфликт sequence, flood | API scope; EIP-712; manifest; уникальные позиции; лимиты | Разрешенный producer может подписать ложное содержание |
| Scheduler → transaction signer | Ошибка batch, fee, registry, nonce | Signer policy проверяет chainId, to, function, zero value, fees, event set | Ошибка доверенного host может остановить сервис |
| Publisher → Ethereum | Таймаут ответа после принятия, повтор RPC, reorg | Durable raw transaction до send; reconciliation; occurrence state | Включение и цена не гарантируются сервисом |
| RPC → reader | Неверный chainId, ложный receipt, устаревшая finality, неполный log range | Закрепленный источник; сверка block/parent/receipt/log/tx binding; range accounting | Злонамеренный доверенный canonicality provider может обмануть reader |
| Blob retriever → verifier | Чужие bytes, неполный blob, неверные cells/proofs | KZG, versioned hash, длина, frame, bounded decode, signatures | При недоступности всех копий данных восстановление невозможно |
| Archive → reader | Повреждение, удаление, подмена metadata | Hash checks, KZG, chain binding, независимая копия | Архив не доказывает сам по себе canonical inclusion |
| Reader → consumer | Повторная доставка, GAP, equivocation, lease timeout | Локальный inbox и contiguous cursor одной транзакцией с business state | Внешний эффект без downstream idempotency может повториться |
| Browser → BFF | XSS, CSRF, потеря session, подмена scope | Escaping, CSP, cookie, CSRF, серверный RBAC | Доступный пользователю payload нельзя сделать секретным через UI |
| Operator → control plane | Ошибочная массовая команда, повтор запроса | Preview, bounded scope, revision check, audit, idempotent job | Owner остается доверенным администратором deployment |
| Build → runtime | Подмена зависимости, image или setup | Lockfile, checksum, digest, проверяемый CI | Отдельный полный аудит всех upstream компонентов не заявлен |

Финальная схема авторизации — пересечение условий: permission HTTP principal ∩ app scope ∩ producer scope ∩ manifest ∩ подпись ∩ проверка последовательности. Отсутствие одного условия не компенсируется наличием остальных. Publisher должен отвергать successor с неизвестным predecessor; reader может сохранить поздний predecessor и out-of-order occurrence, блокируя consumer до закрытия GAP.

## 10.4. Identity, роли и API keys

### 10.4.1. Матрица действий

Роли относятся к административным пользователям. Producer API key — отдельный principal, не разновидность owner. Все роли дополнительно ограничены разрешенными appId. Доступ к одному stream не должен раскрывать payload другого приложения через поиск, export или SSE.

| Действие | viewer | operator | owner | benchmark_runner | Producer key |
|---|---|---|---|---|---|
| Читать разрешенные события, статусы и опубликованные политики | Да | Да | Да | Только свой стенд | Только при read scope |
| Читать payload, raw signatures и raw evidence | Отдельный payload:read scope | То же | То же | Только fixture/run scope | Отдельный scope |
| Менять scheduler policy, pause/resume dispatch | Нет | Да | Да | Только изолированный benchmark | Нет |
| Retry retrieval, reconcile, DLQ replay | Нет | Да | Да | Только свой run | Нет |
| Создавать/отзывать API keys, управлять пользователями | Нет | Нет | Да | Нет | Нет |
| Менять deployment manifest, trust source, registry | Нет | Нет | Только CLI transition | Нет | Нет |
| Запускать benchmark | Нет | Да, разрешенный стенд | Да | Да, ограниченный preset | Нет |
| Отправлять signed event | Нет | Нет | Нет по одной admin session | Только test producer key | Да, events:publish |
| Получать приватный ключ или raw signed transaction через UI | Нет | Нет | Нет | Нет | Нет |

Payload scope ограничивает выдачу через сервис, но не скрывает уже опубликованные on-chain bytes. Диагностические exports по умолчанию содержат только идентификаторы, состояния и агрегаты. Полный экспорт payload — отдельное аудируемое действие в разрешенном scope.

### 10.4.2. Жизненный цикл credentials

API key состоит из публичного keyId и криптографически случайного секрета длиной 32 bytes. KeyId служит lookup, секрет сравнивается в constant time с сохраненным SHA-256 digest. Это решение применяется к случайным ключам высокой энтропии; пароли пользователей должны храниться с Argon2id, не с быстрым SHA-256. Начальные параметры Argon2id для проекта: memory 64 MiB, iterations 3, parallelism 1; M0 измеряет время на reference host, фиксирует параметры и ограничивает конкурентные login computations.

Ключ показывается только в момент выдачи; повторное чтение секрета невозможно. Запись включает owner, scopes, appIds, разрешенные пары producer/epoch, права serviceClass, createdAt, expiresAt, revokedAt, lastUsedAt. Отсутствие expiresAt разрешено только для явно отмеченного local-demo профиля; prod-like требует срок до 90 суток. Отзыв проверяется на каждом write; кеш read authorization живет не более 5 секунд. Ошибка authentication не раскрывает, существует ли keyId. Authorization header не переносится на redirect.

Первый owner создаётся через форму первоначальной настройки либо локальной командой из stdin/secret file; фиксированного пароля в репозитории нет. Для формы требуется случайный 256-bit код из закрытого локального файла установки (`0600`, без symlink), выдаваемый только явной командой `make setup-code`. Публичный статус сообщает только доступность первоначальной настройки и не содержит кода. HTTP mutation проверяет точный Origin, persisted rate limits, код до Argon2 и строгую схему входа. Role, app, scopes и допустимые lanes определяет сервер; grants на отправку выдаются только при явно отмеченном checkbox, по умолчанию они пусты. Web и CLI используют одну PostgreSQL advisory transaction lock: после создания owner повторная первоначальная настройка закрыта, включая конкурентную попытку и перезапуск. Вход после создания проходит через штатный login/session механизм. Изменение пароля отзывает предыдущие sessions. Recovery owner credential проходит через локальную административную процедуру с audit; универсального HTTP bypass нет. Оператор не видит password hash и не может присвоить себе owner.

## 10.5. BFF session и безопасность браузера

Dashboard хранит session на сервере: случайный session token 32 bytes, в БД — digest, userId, role/scopes, время выдачи, idle/absolute expiry, revokedAt. Начальные пределы: idle 30 минут, absolute 8 часов. После login и смены прав выдается новый идентификатор; logout инвалидирует серверную запись до удаления cookie.

Production cookie: `__Host-bb_session`, `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, без `Domain`. Только явно заданный `local-demo` допускает HTTP на loopback и другое имя cookie с видимым предупреждением. Секреты API, producer keys, session token и raw transactions запрещены в localStorage, sessionStorage, URL и клиентских environment variables. HttpOnly уменьшает доступ script к cookie, но само по себе не защищает mutating requests от CSRF. [Источник: OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

Каждый POST/PATCH/DELETE BFF требует session-bound CSRF token в заголовке и совпадение `Origin` с закрепленным origin. Login отдельно проверяет origin и rate limit. Разрешенные cross-origin credentials не включаются в R1. При отсутствии Origin у служебного CLI используется Bearer API key соответствующего scope, а не cookie route. SameSite не заменяет проверку CSRF token и origin. [Источник: OWASP CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).

Payload отображается как текст/hex либо через ограниченный schema renderer без HTML. Не использовать `dangerouslySetInnerHTML` для пользовательских значений. CSP разрешает только ресурсы собственного origin и явно утвержденные статические источники; скрипты получают nonce, unsafe-eval запрещен в release. `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, ограниченная Referrer-Policy и `Cache-Control: no-store` для sessions, exports и чувствительных API. Браузерный bundle не содержит server configuration или stack traces.

## 10.6. Signer policy и on-chain проверки

Producer key подписывает только Event и Checkpoint BB-1. Publisher использует другой EOA для оплаты и подписи транзакций. Consumer и dashboard не получают ни один из этих ключей. Secret file монтируется read-only только в соответствующий процесс; приватный ключ не задается в command line. Изолированный remote signer — возможное расширение, но R1 должен работать с безопасно ограниченным локальным signer adapter.

Direct fallback использует третий выделенный gas-paying EOA в producer CLI, отдельно от producer Event key и publisher account. Его expected address закрепляется в конфигурации. Fallback signer применяет те же ограничения chain/registry/value/selector/fees; producer не получает произвольный кошелек через API. Отдельный durable fallback nonce ledger сохраняет intent, exact signed network bytes, hashes lineage, receipt/finality и reservations до send. Потеря ответа и replacement обрабатываются теми же правилами UNKNOWN и immutable payload, что у publisher; неопределенность исходного publisher tx не скрывается второй публикацией и ее расходы учитываются отдельно.

Перед каждой подписью transaction signer проверяет: ожидаемый chainId; точный registry; zero ETH value; selector разрешенной функции; blobIndex=0; ровно один blob при blob publication; допустимые размеры/count; nonce reservation; неизменяемый event set; максимальный execution fee, blob fee, total reservation. У signer нет разрешения произвольного `sendTransaction` из UI. Проверка сравнивает фактическую транзакцию с persisted intent, а не только ответ scheduler.

При старте проверяются deployment address, code hash без ошибочной подмены на metadata hash, ABI/version и deployment block. Если code отсутствует или отличается — readiness для publication=false. Permissionless registry не исключает чужую публикацию недопустимого batch: reader проверяет полные bytes и все event signatures самостоятельно. EVM не получает содержимое blob из EIP-4844 как обычные calldata; контрактная metadata не заменяет off-chain verification. [Источник: EIP-4844](https://eips.ethereum.org/EIPS/eip-4844).

KZG adapter загружает trusted setup, checksum которого находится в release manifest. Отсутствие/несовпадение setup блокирует blob path; автоматическая загрузка произвольного setup URL при старте запрещена. c-kzg revision, binding revision и поддерживаемая архитектура фиксируются вместе; vectors выполняются после сборки native binding. [Источник: c-kzg-4844](https://github.com/ethereum/c-kzg-4844).

## 10.7. Входные ограничения и устойчивость к перегрузке

Порядок intake: транспортный body limit → parse/wire schema → authentication/scope → cheap domain/length checks → request rate limit → digest/signature/manifest → dedup и authentic conflict lookup → application schema eligibility → predecessor и capacity checks → atomic durable insert. Дорогие ошибки не должны обходить rate limits. Бизнес-схема payload не должна скрыть настоящий конфликт двух подписанных позиций: authentic competing event сохраняется как evidence и блокирует lane, даже если его application payload schema недопустима. Недействительная подпись такого права не дает.

Повтор уже принятого eventId проверяет равенство подписываемых полей и payload и возвращает существующий admission receipt без нового quota debit; другая валидная подпись того же digest также является duplicate. Одной content row, записанной только для evidence, недостаточно для200: требуется ранее зафиксированный durable admission. Заполнение backlog само по себе не превращает принятый ранее повтор в новый admission. Sequence, уникальность и резервирование емкости повторно проверяются внутри транзакции; conflict evidence фиксируется отдельным правильным путем до ответа409, а не теряется вместе с rollback admission.

Базовые лимиты: HTTP JSON 131072 bytes, payload 8192 bytes, records/batch 256, ABI batch 126972 bytes, очередь 100000 событий и 5000 на producer, read page max 500, SSE hint buffer 1000. Это независимые ограничения. Для бинарного payload в JSON проверяется размер декодированных bytes; строка hex не считается payload того же размера по числу символов.

Дефолты сети сервиса: header timeout 10 секунд; body receive timeout 15 секунд; request processing timeout 30 секунд; не более 32 конкурентных crypto/decode задач на reference host и отдельный ограниченный worker pool, исходно 4 worker. Rate limit по keyId и producer должен включать invalid attempts и не позволять умножить fairness созданием stream. Начальный intake bucket — 20 запросов/секунду на producer с burst 40, глобально 200/секунду с burst 400; эти значения versioned и проверяются нагрузкой, а не объявляются производительностью системы.

ABI offsets, длины массивов, padding, enum/serviceClass, числа и строки проверяются до allocation. Нельзя передавать attacker length напрямую в buffer allocation. Archive downloader вводит предел результата, timeout и ограниченное число параллельных fetch; gzip/brotli transport не должен расширять данные без лимита. Декомпрессия прикладного batch в BB-1 отсутствует. Пагинация и SQL используют параметризованные запросы; произвольный sort/SQL/table name от клиента запрещен.

## 10.8. Архив, сеть и права хранилищ

Object key строится из нормализованных chain/registry/block/transaction/blob identifiers, а не из пользовательского filename. Запрещены `..`, абсолютные пути и отсылки к произвольным URL. Archive endpoint и RPC allowlist задаются оператором в конфигурации; изменение требует применения проверенной config revision. Redirect на другой host отклоняется. Разрешенный локальный MinIO endpoint оформляется явным исключением для стенда, не общим запретом private IP.

Writer имеет put/get на свой prefix, reader — get/list нужного диапазона, backup job — отдельные права. Delete не доступен обычному publisher/reader. Archive metadata содержит источники, hashes, длины, codec и время получения; доверять ей без bytes verification нельзя. Обнаруженный CORRUPT object помещается в quarantine с отдельным идентификатором, исходное evidence сохраняется; исправленная копия публикуется после проверки и не скрывает факт инцидента.

PostgreSQL roles отделяют publisher, reader и control. Shared PostgreSQL instance допустим, общий superuser credential для сервисов — нет. Миграционный owner не передается runtime. SQLite consumer хранит inbox, business data и cursor в одной БД; файловые права не дают другим контейнерам запись. S3, PostgreSQL и internal metrics ports доступны только внутренней сети либо loopback.

## 10.9. Логи, audit и безопасная остановка

Structured log содержит timestamp, service, deploymentId, release, requestId, severity, code и разрешенные identifiers. Payload, API key, cookie, Authorization, database URL password, signer key, raw transaction, полный upstream URL с credentials и unrestricted exception object удаляются до сериализации. EventId/txHash допускаются в логах, но не как Prometheus labels.

Audit записывает actorId, scope, действие, target, reason, before/after revision, operationId, outcome, timestamp и requestId. Отклоненные owner-level операции также аудируются. Audit является операционным журналом, а не заявлением криптографической неизменяемости при компрометации host. В R1 его сохраняют вместе с policy history без автоматического удаления.

Safe stop имеет две отдельные ручки: intake pause и dispatch pause. Остановка dispatch запрещает новые подписи/отправки, но сохраняет read-only reconciliation уже отправленного и archiving. Consumer safe stop запрещает новые business commits, но не удаляет inbox. Любая уже подписанная транзакция остается потенциально исполнимой; остановка процесса и lease revocation не отменяют ее. Восстановление происходит только после проверки сохраненных attempts и контекста сети.

## 10.10. Проверка безопасности R1

Security evidence включает отрицательные tests для всех ролей/scopes; domain/signature malleability/replay vectors; poisoned metadata; лимиты decoder; CSRF/session/logout; XSS payload; secret redaction; SQL/URL/path attacks; отказ archive и RPC; переполнение очереди; повтор после неизвестного результата send; несовпадение code hash; dependency и container scans с pinned database timestamp.

Для находок записываются reproduction, impact, affected release, correction и regression test. Эксплуатируемый путь к раскрытию ключа, обходу signature/authorization либо повторному необратимому применению блокирует R1. Ложноположительное срабатывание scanner закрывается письменным обоснованием. Отсутствие findings не называется независимым security audit. Сценарии восстановления находятся в [15_RUNBOOKS.md](docs/15_RUNBOOKS.md).

## 10.13. Безопасность Jobs и remote workspace

[Глава24](docs/24_LOCAL_CRUD_AND_CLOUD.md) расширяет RBAC scopes `jobs:read`, `jobs:write`, `jobs:publish` и workspace access. Local owner/operator не получает неограниченный signer: только configured app/lane/classes. BFF проверяет current local account/role/grants; внутренний producer не доверяет actor из клиентского JSON. Disable user отзывает session и немедленно прекращает BFF access даже до remote membership reconcile.

Cloud runtime role — non-owner/non-superuser/NOBYPASSRLS; schema не exposed в Data API, anon/authenticated grants отсутствуют. RLS USING/WITH CHECK и BFF authorizations защищают PRIVATE/WORKSPACE views, note authorship и app scope. Проверить запрет смены ownership через PATCH, actor leakage в pool и cross-workspace IDOR. CA/hostname verification и TLS обязательны; service/migration DSN, password и Supabase admin credentials не попадают в NEXT_PUBLIC, JS, logs или отчёт.

Local CRUD не даёт права удалять signed history. Delete/clone/publish races, revision overflow, body limits, idempotent commit recovery и note XSS входят в security review. Cloud metadata и опциональный AI output не являются командами для signer, SQL, fee changes или установки статусов событий. Провайдер недоступен — partial degradation с сохранением unsaved form, без ложного success и без перехода на анонимную/public БД.


---

<a id="chapter-13"></a>

# 11. Интерфейс управления и исследования

*Модульный источник: [docs/11_UI.md](docs/11_UI.md).*


**Версия:** 1.1.0. **Назначение:** dashboard для демонстрации, эксплуатации и воспроизводимых исследований BlobBus BB-1. UI реализуется на Next.js/React; обращается к BFF и API. Описанные экраны и команды являются заданием на разработку. Исходные цифры без runId и evidence не являются результатами измерений.

UI использует capability manifest релиза: в MVP/P0 не требуется реализованный signed Checkpoint workflow. Его элементы обозначаются «Доступно в R1/P1» и не смешиваются с состоянием «Checkpoint отсутствует» у уже реализованной функции. MVP recovery report проверяет фиксированный finalized range; в R1/P1 обязательна отдельная проверка полноты до подписанного Checkpoint. Аналогично P1 benchmark/fairness controls активируются только при наличии соответствующей server capability.

Базовый редактор policy MVP (draft/validation/preview/history/activation и safe flush) обязателен уже в P0 и работает с MVP batcher. Поля полного EDF/DRR/predictor становятся активны после M5/P1 по capability manifest; до этого UI не изображает их работающими. Benchmark Lab имеет P0 navigation shell с явным статусом недоступной функции, а реальные runs/графики/экспорт реализуются в P1.

## 11.1. Информационная архитектура

Главный маршрут курсовой ветки — **«Задания»** (`/jobs`). `/`, `/method`, `/overview` и `/home` перенаправляются на него. Отдельная вводная страница о методе удалена по уточнению владельца от 30.11.2026. Основная навигация содержит «Задания», «События», «Исследования» и «Общие данные» в пределах прав пользователя; управление — «Политика отправки» и «Пользователи». Потоки, проверка отправки, проблемы доставки, журнал отправок и ключи API доступны в сворачиваемом разделе «Инструменты». Карточки событий и прогонов имеют самостоятельные URL. Исследование отказов/абляций доступно по `/benchmarks/research`, фактическая сеть — через `?source=LOCAL_EL_CL|TESTNET` и `/benchmarks/network/{runId}`. Пользователь без `jobs:read` попадает в доступные исследования либо свой профиль. Полный каталог и сценарии —24.8. Не менее трёх функциональных экранов — нижняя граница критериев. On-chain manifest через UI не редактируется.

Session workflow использует BFF routes `/bff/v1/auth/login`, `/logout`, `/session`, `/password` по [08_API.md](docs/08_API.md). Browser session не передается напрямую producer API как Bearer key. Административные read/write операции проходят BFF с сохранением actor/scopes; service credential BFF не повышает пользовательскую роль.

Верхняя панель показывает текущий раздел и меню «Подключение». В нём доступны chainId, настройка reader/publisher, Registry, appId, manifest digest, источник проверки цепочки и время последнего успешного чтения. Постоянные надписи «Локальный стенд · данные fixture», «local-demo · HTTP без шифрования» и рекламное введение удалены по прямому указанию владельца. Фактическое происхождение исследовательских данных сохраняется рядом с измерениями и в экспортах: симуляция не выдаётся за сетевой результат. Изменение профиля или сбой RPC не должны незаметно переключать сеть.

Общая сводка разделяет: API reachable, publisher intake, dispatch, reader scan lag, источник canonicality, current finalized block, archive availability и consumer blocked lanes. Одно зеленое «Все проверено» не допускается. Точные адреса, hashes, block numbers и wei доступны в detail view; сокращение в таблице не меняет значение при копировании.

## 11.2. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-UI-001 | Сохранить navigation shell исходных трех разделов и восстанавливаемые filters/detail URLs; работающий Benchmark Lab и дополнительные jobs/workspace/users routes P1 | P0 | Browser navigation, refresh, back/forward |
| REQ-UI-002 | Обеспечить доступ к deployment/network/source через меню подключения; у исследовательских измерений явно различать модель и фактическую сеть | P0 | Раскрытие подключения и скриншоты источников исследования |
| REQ-UI-003 | Показывать независимые оси verification, occurrence, availability и consumer state | P0 | Смешанные статусы одного event |
| REQ-UI-004 | Соблюдать RBAC и scope; сервер повторно авторизует каждое действие | P0 | Все роли и прямые API requests |
| REQ-UI-005 | Policy editor поддерживает draft, validation, preview, expectedRevision и immutable history | P0 | Конкурентная активация и rollback policy |
| REQ-UI-006 | Не менять deadlines уже accepted событий при активации новой политики | P0 | Сравнение detail до/после activation |
| REQ-UI-007 | Pause intake и pause dispatch отображать отдельно; неизвестные transactions остаются на reconciliation | P0 | Pause в фазах PREPARED/SIGNED/UNKNOWN |
| REQ-UI-008 | Для recovery action показывать scope, предусловия, reason и результат durable job | P0 | Повтор клика, timeout, browser reload |
| REQ-UI-009 | Не предоставлять SKIP GAP/DLQ/CONFLICT, ручную установку FINALIZED либо безусловный reset nonce | P0 | Ревизия UI/API и негативный тест |
| REQ-UI-010 | Установить правила валидации форм, чисел и ошибок из §11.7 | P0 | Граничные и локализованные inputs |
| REQ-UI-011 | Для каждого data block реализовать loading, empty, filtered-empty, error, stale и forbidden | P0 | Mock state gallery и E2E fixtures |
| REQ-UI-012 | SSE использовать только как hint; после gap/reconnect перечитывать snapshot через API | P0 | Потеря уведомлений, reconnect, slow client |
| REQ-UI-013 | Полный payload выдавать только по payload:read и безопасно отображать как данные | P0 | XSS fixtures и scoped role |
| REQ-UI-014 | Benchmark запускать после dry-run и показывать immutable run manifest, budgets и environment | P1 | Dry-run errors и actual run |
| REQ-UI-015 | Графики benchmark отделяют observed, estimated, simulated, missing и failed measurements | P1 | Zero samples, failed repeats, CI |
| REQ-UI-016 | Экспорт связывать с runId/config hash/release и не включать секреты | P1 | Проверка manifest и redaction |
| REQ-UI-017 | Поддержать клавиатуру, видимый focus, screen reader labels, контраст и reflow из §11.8 | P1 | Автоматическая и ручная accessibility проверка |
| REQ-UI-018 | Работать на ширине 360–1920 CSS px и при zoom 200%; плотные таблицы имеют доступную альтернативу | P1 | Browser matrix и ручная проверка |
| REQ-UI-019 | Не сохранять credentials в browser storage и не присваивать optimistic success изменяющим операциям | P0 | Storage inspection и timeout после commit |
| REQ-UI-020 | Для диагностики предоставлять requestId, operationId и копируемый безопасный support bundle | P1 | Error state и audit correlation |
| REQ-UI-021 | Отображать точные accounting values без потери uint64/wei и разделять estimate/reserved/actual | P0 | Значения выше Number.MAX_SAFE_INTEGER |
| REQ-UI-022 | Проверять критические сценарии и состояния по §11.10 до приемки R1 | P1 | Записанные результаты E2E и visual review |

## 11.3. Экран «Потоки и политики»

### 11.3.1. Список потоков и lane

Таблица содержит display name, streamId, appId, число разрешенных producers, число lane, backlog events/encoded bytes, oldest accepted age, ближайший effective deadline, число blocked lanes, состояние intake и текущую policy version. Topic не получает собственный fairness weight: weight относится к producer. В деталях topic отображается таблица lane с producer, epoch, последний accepted sequence, последний finalized verified sequence, consumer contiguous sequence и checkpoint target.

Фильтры: appId, producer, service class, наличие backlog, blocked reason, поиск по display name/streamId. Порядок по умолчанию: наиболее ранний effective deadline, затем streamId. Выбор сортировки уходит на сервер; строки из разных snapshots не перемешиваются. Для большой очереди не запрашивать все события ради вычисления счетчика.

Нажатие lane открывает ее историю в разделе событий. «Нет событий» означает отсутствие данных в текущем scope; «Нет доступа» не раскрывает количество чужих событий. Новый display name можно связать с уже разрешенным streamId в конфигурационном draft. Создать новый producer/epoch или автоматически начать новый lane через изменение имени нельзя.

### 11.3.2. Карточка действующей политики

Показать policyVersion, hash, activatedAt, actor и причину; сроки urgent/standard/bulk; producer weights; долю обычного трафика; urgent admission limits; scheduler wait guard; fee caps и budget; queue quotas. Под каждым сроком пояснение: «Отсчет от durable acceptance. Dispatch означает прием транзакции RPC; включение и финальность измеряются отдельно».

Для каждого поля источником является server-side schema. Значения по умолчанию BB-1: 15000/60000/300000 ms; weights 1–100; reservation 20%; guard 2000 ms; min expected savings 0.05; EWMA alpha 0.2. Поля не показывают устаревшее значение по frontend default, если backend прислал неизвестную schema version: editor блокируется с указанием несовместимости.

Форма draft группирует параметры: deadlines, fairness, cost/wait, quotas. Использовать два представления: удобные единицы ввода и точные нормализованные значения в preview. Wei принимаются десятичной строкой, без округления в floating point. Новые deadlines относятся к новым admissions; ранее принятые события сохраняют acceptedAt, deadline и исходную policyVersion.

### 11.3.3. Workflow изменения

1. Operator/owner нажимает «Создать версию»; сервер создает draft на основе конкретной active revision.
2. Пользователь изменяет разрешенные поля, заполняет непустой reason длиной 1–500 символов. Неизменяемые chainId, registry, schemas, manifest и epochs показываются read-only.
3. «Проверить» вызывает server validation и preview: список изменений, новый бюджет, переходные последствия, текущий backlog, предупреждение о снижении quota ниже уже накопленного объема.
4. Уменьшение quota не удаляет очередь. Preview сообщает, что новый intake будет ограничен до снижения backlog. Недопустимые значения блокируют activation.
5. «Активировать» отправляет expectedRevision и expectedActiveVersion по API schema. При `409` показать diff с новой серверной версией и предложить пересоздать draft; молчаливого overwrite нет.
6. До подтвержденного ответа версия остается «Активация уточняется». При timeout UI получает operation state через API. После успеха перечитываются active policy и history.

Возврат к прежним параметрам создает новую policy version на основе выбранной истории. Старый номер не переиспользуется, прежние deadlines не переписываются. Autosave draft может работать только после явного создания draft; пользователь видит «Сохранено / Есть несохраненные изменения / Ошибка сохранения».

Изменяемый draft сохраняется через PATCH; успешная validate фиксирует его digest и запрещает дальнейший PATCH этой версии. При необходимости изменить validated version UI создает новый draft на ее основе и повторяет validation. Policy list/current/detail читаются через отдельные GET routes control API, а не вычисляются из последнего browser state.

### 11.3.4. Pause/resume и учетные данные

Две отдельные панели управления: intake и dispatch. Modal указывает target `intake|dispatch|both`, deployment, app scope, queue size, число SIGNED/UNKNOWN attempts, причину и ожидаемую revision. При pause dispatch пояснить, что уже подписанное может быть включено и что reconciliation продолжится. Resume заблокирован при финальном конфликте, неверном signer/contract context или незавершенной обязательной проверке.

«Проверить отправку сейчас» вызывает `POST /v1/control/scheduler/flush` с reason/revision и stable mutation key. Команда отменяет только ожидание ради экономии; nonce safety, pause/HALT, prefix, fee/budget/cap checks сохраняются. Если tick вернул EMPTY/BLOCKED, UI показывает эту причину, а не «События опубликованы»: успешное выполнение control operation не означает chain publication.

Owner drawer содержит список пользователей и API key metadata, создание/revocation scoped keys. Новый key показывается один раз в masked field с кнопкой copy и текстом о невозможности повторного чтения. Логи analytics и replay tooling не записывают это содержимое. Сам key не попадает в URL и persistence frontend. Изменение manifest направляет к предусмотренной CLI transition procedure; кнопки «Сменить producer key на лету» нет.

Если ответ первого создания key потерян, stable retry возвращает metadata и `secretUnavailable`: UI сообщает «Ключ создан, секрет не получен» и предлагает owner отозвать этот key и создать новый. Повторная выдача сохраненного plaintext не предполагается. Login/password/user management и key routes имеют точные DTO в API-разделе; все create/revoke/reset действия отражаются в audit и не расширяют app scope инициатора.

## 11.4. Экран «События и восстановление»

### 11.4.1. Поиск и представление состояний

Фильтры: eventId, lane, sequence/range, appId, producer, serviceClass, policyVersion, attemptId, txHash, transport, блоки, verification, occurrence, availability и consumer status. Большие integers обрабатываются строками. Date filter явно указывает выбранное время: createdAt, acceptedAt, includedAt либо finalizedAt. Отсутствующий acceptedAt для события, найденного независимым reader, отображается прочерком с пояснением.

Строка события: eventId, lane/sequence, type/schema, payload size, transport occurrences, независимые status badges, created/accepted ages и причина блокировки. Одно событие может иметь несколько occurrences, например blob и calldata; строка не удваивает event count. Доступность одного occurrence не автоматически означает доступность всех остальных.

| Ось | Значения в UI | Пояснение |
|---|---|---|
| Проверка события | UNVERIFIED, VALID, INVALID, CONFLICT | Подпись, схема, domain и конфликт позиции |
| Состояние occurrence | INCLUDED, FINALIZED, ORPHANED | Привязка к конкретному блоку/transaction |
| Данные occurrence | UNKNOWN, AVAILABLE, UNAVAILABLE, CORRUPT | Получены ли и проверены ли bytes |
| Batch | STRUCTURE_INVALID, VALID, PARTIALLY_VALID | Структура и результаты проверки записей |
| Consumer | READY, BLOCKED_GAP, BLOCKED_CONFLICT, APPLIED, RETRY, DLQ | Статус конкретной subscription |
| Publisher attempt | PREPARED, SIGNED, SUBMITTING, UNKNOWN, SUBMITTED, INCLUDED, FINALIZED, REVERTED, REPLACED, CANCELLED | Самостоятельная история отправки |

Badge всегда имеет текст/иконку, а не только цвет. Hover и focus раскрывают причину и время наблюдения. «VALID» не означает «FINALIZED» или «APPLIED». «UNAVAILABLE» не объявляется потерей всех копий до завершения recovery поиска.

### 11.4.2. Детали события

Detail содержит immutable identity fields, computed eventId, payloadHash, результат signature verification и число evidence versions, source manifest revision, accepted policy и deadline, previousEventId, ссылки на predecessor/successor, schema validation, все occurrences и их blockHash/txHash/logIndex. Metadata-only `GET /v1/events/{eventId}` и списки не содержат payload или raw signature. Полную подпись/evidence разрешено показывать только после явного content-запроса с payload:read; приватный ключ и raw signed transaction отсутствуют при любой роли.

Timeline группируется по источнику часов: producer createdAt помечен недоверенным диагностическим временем, durable acceptedAt — временем publisher, chain inclusion/finality — наблюдениями reader. Разница двух часов не называется точной network latency без синхронизированного стенда. Для неизвестных дат не подставлять ноль.

Payload и raw signature загружаются отдельно по нажатию через `GET /v1/events/{eventId}/content` при наличии events:read+payload:read. По умолчанию показываются размер, hash и schema. Отсутствие payload:read дает403 и не заменяется загрузкой через list/detail endpoint. Текстовый preview ограничен первыми 4096 bytes с пометкой усечения; скачивание полного допустимого payload — отдельное действие. Несоответствие UTF-8 переключает отображение на hex без попытки исполнения либо интерпретации HTML.

### 11.4.3. Recovery workspace

Вкладки внутри второго раздела: «GAP и конфликты», «Отправки», «Архив», «Доставки и DLQ». Каждая карточка связывает issue с lane, checkpoint target, last known block и последним operationId. Доступные операции:

| Состояние | Действие operator/owner | Результат / запрет |
|---|---|---|
| UNKNOWN attempt | «Уточнить отправку» | Reconciliation по persisted hash/nonce; не новый event |
| SUBMITTED, fee недостаточен | «Уточнить отправку» и открыть nonce/fee diagnostics | Штатный reconciler; ручной fee replacement доступен только через контролируемый CLI RB-02 |
| UNAVAILABLE | «Повторить получение» | Job с ограниченными adapters и сроком; исходный статус сохраняется до проверки |
| CORRUPT | «Проверить независимую копию» | Quarantine evidence; проверенный replacement object |
| BLOCKED_GAP | «Найти предшественника / пересканировать диапазон» | Не меняет contiguous cursor до получения проверенной цепочки |
| BLOCKED_CONFLICT | «Открыть evidence» | Применение остается остановлено; ручного выбора победителя в R1 нет |
| RETRY / DLQ | «Повторить доставку» | Новый delivery attempt того же eventId после устранения причины |
| Финальный конфликт | «Экспорт диагностики» | HALT; обычный Resume недоступен |

Для административного retry требуется reason, scope и подтверждение конкретного объекта. Bulk operation ограничена серверным max count, предварительно показывает exact selection snapshot; фильтр «все» не превращается в бесконечный запрос. Ошибка отдельного элемента не скрывается общим success.

Control operation проходит состояния PENDING/RUNNING/SUCCEEDED/FAILED по [08_API.md](docs/08_API.md). Запрос остановки benchmark — отдельная operation; его принятие не означает отмену уже выполненного внешнего действия. До отправки mutation UI создает стабильный UUID Idempotency-Key. Browser refresh восстанавливает progress по operationId; сетевой timeout сообщает «Результат запроса уточняется» и предлагает status lookup. Если потерян даже первый ответ с operationId, UI повторяет точно тот же key/body; новый ключ для той же неопределенной операции не создается. Это правило не заменяет event publication idempotency, где ключом является eventId.

## 11.5. Экран «Benchmark Lab»

### 11.5.1. Создание запуска

Роль benchmark_runner действует только в назначенном benchmark deployment и namespace; operator/owner также запускают только разрешенные их scope профили. Нельзя направить benchmark в произвольный RPC URL из формы. Owner выбирает уже разрешенную environment configuration. Testnet publication требует отдельного признака разрешения расходов и лимита; UI показывает estimate и жесткий spending cap перед запуском.

Форма содержит preset, source `SIMULATION|LOCAL_EL_CL|TESTNET`, workload version, seed, число producers, lane distribution, arrival pattern, payload distribution, serviceClass mix, duration, warm-up, repeats, baseline policies и output range. Baseline selector показывает B0 calldata_immediate_v1, B1 calldata_batched_v1, B2 blob_full_timeout_v1, B3 bam_like_v1, B4 auto_current_v1, B5 edf_drr_auto_v1, B6 amfs_adapt_v1 и B7 blobbus_v1. Правила presets и статистические методы берутся из [13_BENCHMARKS.md](docs/13_BENCHMARKS.md), а не дублируются другой фронтенд-логикой. При изменении любого поля previous dry-run становится stale.

Dry-run показывает нормализованный manifest, workload checksum, точные release/codec/policy versions, fork capability, expected event count, границы объема, возможные transport branches, недостаток gas/budget/storage и расчет resource limits. Невозможность calldata при действующем tx gas cap — отдельная причина, а не «нулевая стоимость». Если обе ветви infeasible, Start заблокирован.

После Start сервер возвращает runId; форма превращается в immutable summary. Нельзя менять workload или policy run задним числом. Повтор запуска создает новый run с явной ссылкой `rerunOf` и тем же либо новым seed. Stop имеет режим graceful: прекращает новые admissions, отмечает незавершенные элементы и продолжает необходимый reconciliation; unresolved attempts и неполные measurement windows остаются в итоговом статусе.

### 11.5.2. Результаты и честное представление

Показывать фазу run, число planned/created/accepted/rejected/dispatched/included/finalized/applied событий, elapsed time и выполненные repeats. Progress относится к конкретной фазе; 100% генерации не означает завершение finality. При зависшем provider не рисовать линейно растущие вымышленные проценты.

Панели результатов: actual paid cost/event и cost/byte; accepted-to-dispatch и producer-create-to-dispatch; tail latency; deadline misses; fairness по producer; backlog; blob fill ratio по actual encoded bytes; rejection reasons; inclusion/finality delay; availability/recovery duration. Для integer wei показывать точное значение в tooltip/export; decimal ETH — только форматированное представление с указанной точностью.

Observed transaction costs включают paid reverted и duplicate transactions. Estimate, reserved budget и actual debit — разные серии. Стоимость receipt до FINALIZED помечается provisional; upper money reservation сохраняется до finalized receipt. При status0 event reservation и service credits не освобождаются до финальности этого reverted receipt. Orphaned receipt исключается из окончательного canonical expense после reconciliation, а evidence остается. Simulation results помечены на заголовке, каждой карточке и в export manifest. Тест на local chain не называется mainnet экономией. Для confidence interval показывать метод, N независимых repeats и invalid/missing runs. Недостаточное N означает «Недостаточно наблюдений», не интервал нулевой ширины.

График имеет текстовое описание, доступную таблицу данных, единицы измерения и легенду. Отсутствующие значения не соединяются сплошной линией; 0 и missing различаются. Цвета policy закреплены в пределах report. Экспорт содержит CSV/JSON результатов, Markdown summary, immutable manifest и checksums; спецификация delivery format находится в benchmark-разделе. UI скачивает готовый server artifact, не пересчитывает научный результат в браузере.

## 11.6. Обновление, пагинация и ошибки

SSE сообщает об изменении и инициирует bounded refetch. Оно не является durable event consumption. При reconnect, неизвестном event cursor либо переполнении hint buffer выполняется snapshot refresh; UI показывает краткий banner «Данные обновляются после разрыва связи». Fallback polling активного экрана — один запрос не чаще раза в 5 секунд, backoff при ошибках; background tab уменьшает частоту. Открытый detail обновляет статус, не сбрасывая позицию чтения payload.

| Состояние компонента | Поведение |
|---|---|
| Первая загрузка | Skeleton соответствующей высоты, aria-busy; действия disabled |
| Пустой deployment | Пояснение и разрешенная пользователю ссылка на setup/demo; без вымышленных строк |
| Нет результатов фильтра | Сохранить фильтры, предложить сброс; не показывать onboarding |
| Частичный сбой | Рабочие панели остаются; у отказавшей есть собственные retry и requestId |
| Устаревшие данные | Последний успешный snapshot с timestamp и label stale; мутации требуют актуальной revision |
| 401 | Login flow; безопасный returnTo только внутреннего URL; секреты формы не сохраняются |
| 403 | «Недостаточно прав» без скрытых payload/counts; изменение роли требует нового server state |
| 409 | Специфическая причина: revision, sequence либо idempotency conflict; без общего blind retry |
| 422/413 | Field-level validation либо размер; сохранить безопасный draft |
| 429 | Показать Retry-After, если дан; не запускать polling storm |
| 503 | Указать unavailable/backlog/dependency code; автоматический retry только read/status |

Backend error message используется как данные, не HTML. Пользователь видит краткую причину, безопасные details, requestId и допустимое действие. Raw stack, SQL, token и RPC URL не выводятся. Несохраненный policy draft защищен предупреждением при навигации; это не касается форм с временным показом secret.

## 11.7. Формы и точные значения

Обязательные поля отмечены текстом; placeholder не заменяет label. Валидация начинается после blur/submit, не мешает вводу промежуточного значения. На submit focus переходит к сводке ошибок со ссылками на поля. Ошибки server validation имеют приоритет над устаревшей client schema.

Для uint64/uint256 запрещены scientific notation, знак, дробь и пробелы внутри значения; transport — canonical decimal string. Ведущие нули нормализуются до preview, а не после подписи. Address вводится/проверяется как EVM address, API получает нормализованный lowercase; полный bytes32 — ровно 64 hex digits после `0x`. Invalid checksum у смешанного регистра при ручном вводе адреса показывается явно до нормализации.

Deadline и retry durations вводятся в ms/s с явным unit. Weight — integer 1–100. Ratio — от 0 до 1 с проектными дополнительными ограничениями server schema; reservation не может превышать вместимость. Cross-field validation проверяет guard, max wait, horizon, бюджет и fee caps. Отрицательные/nan/infinity значения отклоняются. Нельзя через форматирование округлить более высокий fee cap, чем подтвержден в preview.

Рекомендуемый текст кнопки на подтверждении: «Активировать версию 12», «Приостановить dispatch», «Повторить получение blob», а не универсальное «ОК». Повторное нажатие заблокировано до получения operationId/ошибки; если ответ потерян, повторяется status lookup. Любая смена выбранного app/deployment сбрасывает неподтвержденную изменяющую форму.

## 11.8. Доступность и адаптивность

Цель R1 — применимые критерии WCAG 2.2 AA для всех обязательных пользовательских сценариев, включая jobs CRUD и cloud workspace, с отчетом автоматической и ручной проверки. Проверяются клавиатурное управление, порядок focus, его видимость, имя/роль элементов, ошибки ввода, контраст, reflow и отсутствие зависимости от цвета. Минимальный текстовый контраст — 4.5:1 для обычного текста; target controls ориентированы на 24×24 CSS px либо допустимое spacing/исключение WCAG. [Источник: W3C WCAG 2.2](https://www.w3.org/TR/WCAG22/).

На 1280+ px таблица и detail могут стоять рядом; 768–1279 detail занимает основную область; на 360–767 используются summary cards и отдельный detail view. Длинные hashes переносятся либо сворачиваются с copy, не расширяют viewport. Для действительно двумерной технической таблицы допускается локальный горизонтальный scroll с видимой подсказкой и доступной карточной альтернативой. Header/footer не перекрывают focus.

Modal управляет focus, возвращает его на инициатор и закрывается Escape, кроме выполняющейся необратимой стадии, где Escape закрывает только окно, а не обещает отменить job. Realtime counters не объявляют каждое изменение screen reader; live region сообщает только завершение операции и существенную ошибку. Поддерживается reduced motion, без мигающих индикаторов и обязательных анимаций. Основной язык русский, protocol identifiers и units остаются точными.

## 11.9. Mock и демонстрационный режим

До интеграции допускается deterministic fixture API с seed и scenario id. Он запускается отдельным явным профилем, имеет постоянный watermark и не использует реальные endpoints/keys. Fixture states обязаны включать конфликт, GAP, orphan, corrupt archive, UNKNOWN send, expired session, concurrent policy revision, пустую выборку и partially failed benchmark.

Production build не подменяет недоступный API mock данными. Mock latency/cost не попадает в research exports как observed. Если UI gallery используется для приемки визуальных состояний, отчет прямо сообщает, какие сценарии проверены на fixture и какие — на реальном backend.

## 11.10. Сценарии приемки UI

Проверить полный путь operator: вход → inspection потоков → draft → validation → activation → trace исходного deadline queued event → pause dispatch → просмотр UNKNOWN attempt → reconcile → resume. Проверить viewer, который видит разрешенный scope, но не выполняет тот же POST прямым запросом. Проверить producer key без admin role и benchmark_runner вне своего namespace.

Во втором сценарии независимо найденный reader event имеет VALID+FINALIZED+UNAVAILABLE, позже получает архив и AVAILABLE, затем блокируется GAP до predecessor. UI ни на одном шаге не показывает APPLIED без consumer evidence. Equivocation демонстрирует обе подписи и остановку lane; DLQ replay не меняет contiguous cursor до успешного применения.

В третьем сценарии Benchmark Lab проходит dry-run, запуск, отмену части повторов, частичный итог и экспорт. Отдельно проверяются отсутствие samples, malformed manifest, infeasible calldata, превышенный cap и повтор запуска с тем же seed. Результаты визуальной проверки сохраняются вместе с release и viewport sizes; критические взаимодействия покрывает E2E suite из [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md).

## 11.11. Прикладные экраны и визуальная система

Jobs/workspace/users реализуют [контракты24.8](docs/24_LOCAL_CRUD_AND_CLOUD.md) с общими state/error/accessibility правилами этой главы. Account onboarding показывает создание первого owner через защищённую одноразовую настройку, создание последующих пользователей владельцем, первый login, смену пароля, remote membership/profile; начальный password маскируется и не включается в учебные screenshots. Границы локальной и общей persistence описаны в помощи соответствующих операций и документации; рабочие формы не перегружены техническими баннерами. Публикация не отображается как немедленная FINALIZED.

Визуальная система курсовой ветки: фон `#F5F7F5`, surface `#FFFFFF`, основной текст `#203536`, secondary `#627575`, accent `#146B5B`, border `#DFE7E3`, светлая навигация `#FBFCFA`. Цвет дополняет подпись состояния. Локальный Inter с Cyrillic, последовательная иерархия форм и metadata, monospace для точных значений с доступным копированием. Главное действие каждого шага выделено, вторичные детали раскрываются по запросу. Это дизайн интерфейса; оформление отчёта отдельно следует предоставленному DOCX-образцу: Times New Roman 12 pt и остальные точные параметры шаблона.

Шкала spacing4/8/12/16/24/32px; единый gutter24px на ноутбуке и16px на телефоне; формы максимум720px, label сверху, error под полем; list toolbar отделён от данных. Primary action один на логический шаг, destructive action вынесен и подписан, перед удалением показываются jobId/revision и последствия. Disabled publish объясняет причину. Inline validation после blur/submit, фокус на error summary; помощь не ограничивается placeholder.

На ширине360–767 navigation сворачивается в доступное меню, детали идут одной колонкой, таблица имеет cards/details либо управляемый horizontal scroll с подписью; основные действия не уходят за экран. От768 применяются две панели, от1200 постоянная side navigation и расширенная таблица. Проверки1366×768,390×844 и360px/zoom200% — проектный контрольный набор, не установленный кафедрой точный перечень устройств.

Для отчёта подготовить обоснование иерархии/контраста/палитры/выравнивания/отступов, UML и актуальные screenshots. До реализации допустимы только явно обозначенные макеты; в пользовательской инструкции chapter3 использовать реальные состояния release, включая валидацию,409 revision conflict и cloud unavailable. Скриншоты с секретами маскировать без изменения демонстрируемого результата. В учебной приёмке пустой Benchmark shell не засчитывается как функциональный экран.

## 11.12. Представление метода в курсовой ветке

Преимущества метода показываются в рабочих действиях и наблюдаемых результатах. Форма задания разделена на описание, данные и параметры отправки. Job ID создаётся автоматически; его редактирование и выбор lane доступны в дополнительном разделе. До 32 МиБ SHA-256 вычисляется в браузере без загрузки файла, включая настроенный HTTP-клиент; для большого файла доступен ввод готового хеша. Приоритеты подписаны «Срочный», «Обычный», «Фоновый» и сохраняют исходные service classes 1/2/3. Сохранение черновика и подтверждённая публикация — разные действия.

После публикации карточка показывает четыре выбираемых этапа: подготовка, публикация, проверка и получение. Каждый раскрывает описание и подтверждённые metadata. Финальность не выводится из `PUBLISHED`; статус получателя отличает применение от ACK. Нет искусственного процента завершения, недоступность источника не подменяется успешным состоянием. Видимая активная карточка автоматически перечитывает состояние; в скрытой вкладке polling приостанавливается.

Сравнение B7 расположено внутри раздела «Исследования». Пользователь запускает проверяемый эксперимент либо выбирает сохранённый результат и контрольную политику. Декоративная модель очереди на отдельной стартовой странице отсутствует.

Для сравнения B7 пользователь выбирает сохранённый прогон и baseline B0–B6. Итоговые wei обрабатываются BigInt; снижение и рост расходов показываются одинаково честно. Процент экономии недоступен при неполном/разном охвате, отсутствии применения, provisional/unresolved расходах или нулевом знаменателе. На графике видны все политики, рядом доступны условия и таблица. Сравнение одной симуляции не объявляется статистическим выводом либо экономией mainnet.

`GET /bff/v1/deployment-context` предоставляет chainId/Registry/app/manifest digest для раскрываемого меню подключения независимо от Jobs. `readerConfigured` и `publisherConfigured` обозначают конфигурацию, не readiness. `canonicalitySource` описывает источник reader; RPC URI и credentials не выдаются. Полный Registry копируется явно. Последняя успешная синхронизация и потеря связи отражаются отдельно.

Policy draft защищён при переходе по ссылке, Back/Forward, reload, ручном перечитывании и выходе. Отмена перехода сохраняет поля. Успешная сохранённая команда снимает guard; неизвестный исход уже отправленной команды восстанавливается по исходному idempotency key/operation ID. Клиент не пересоздаёт такую команду с новым ключом.

Ошибки содержат безопасные requestId, operationId при наличии, Retry-After и allowlist диагностических полей. Support bundle не содержит тела запроса, профиля, заметки, password, session, DSN, RPC URL или SQL/stack. Потеря cloud соединения сохраняет последний подтверждённый снимок и незавершённый ввод, обозначает stale и время прежней синхронизации; 401/403 очищают недоступные серверные данные. Повтор POST/PATCH после последующего удаления отличает исторический успех команды от текущего `resourceDeleted`; RLS-недоступность PRIVATE view обозначается `resourceUnavailable`, без утверждения о физическом удалении.

Сетевой режим принимает только server-owned configuration/workload IDs, выделенный payer, точный бюджет и явное разрешение расхода. Live preflight фиксирует chain/genesis/fork/manifest/policy и проверяемый верхний предел publisher; browser не задаёт произвольный RPC. Production capability этого пути — B7. Симуляционные B0–B7 не выдаются за восемь реализованных сетевых политик. Применение бизнес-эффекта network runner не наблюдает: `applied: null`. Поддержанные source и границы перечислены в `apps/dashboard/NETWORK_BENCHMARKS.md`.

Исследовательский UI запускает versioned `bb1-research-replay-v1`: W6/W7, абляции, чувствительность и отрицательные контроли. Предварительная проверка связывает подписанный вход, manifest/preview hashes и автора. Сервер ограничивает сценарии, число предложений×политик, память, диск, длительность и параллелизм; запуск сохраняется до worker. Результат имеет отдельный журнал, охват, расходы, unknown/orphan/censoring и статус независимого replay. Диагностическое отключение проверки архива не даёт статуса проверенной доставки. Полная frozen training/held-out матрица доступна CLI и остаётся отдельной исследовательской кампанией.

## 11.13. Первоначальное создание администратора

При отсутствии owner интерфейс проверяет `GET /bff/v1/auth/setup`. Состояние REQUIRED открывает форму имени, логина, пароля и его подтверждения, кода первоначальной настройки и необязательного разрешения отправки. Код выдаёт `make setup-code` на сервере. Форма показывает совпадение паролей и требование минимум 12 символов. Учётная запись, роли и manifest grants задаются сервером; неизвестные поля и неверный Origin отклоняются. Запрос защищён ограничением попыток и общей с CLI транзакционной блокировкой bootstrap.

После успешного создания выполняется обычный login с теми же серверными session/CSRF правилами. Если ответ создания потерян, интерфейс сохраняет введённый логин и предлагает обычный вход, очищая пароль; новая bootstrap-команда автоматически не отправляется. Если owner создан в другом окне, форма переключает пользователя ко входу. На существующей установке штатно показывается login. Код, пароли и токены не сохраняются в browser storage, URL, screenshots или журнале.


---

<a id="chapter-14"></a>

# 12. Стратегия тестирования и проверка надежности

*Модульный источник: [docs/12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md).*


Версия: 1.1.0. Статус: **план проверок будущей реализации**. Приведенные тесты и показатели еще не выполнены и не измерены. Нормативная основа — [SPEC_BASELINE.md](SPEC_BASELINE.md); исследовательские эксперименты определены в [13_BENCHMARKS.md](docs/13_BENCHMARKS.md), решение о выпуске — в [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md).

## 12.1. Проверяемые свойства

Проверка разделяет происхождение события, корректность кодирования, положение публикации в цепи, доступность тела, последовательность lane и применение бизнес-эффекта. Успешная транзакция реестра сама по себе не подтверждает остальные свойства. Основные инварианты: принятые durable события не исчезают после process crash; один eventId не вызывает повторный локальный бизнес-эффект; разные eventId на одной позиции не применяются автоматически; consumer не проходит через пробел; изменение подписи, контекста или тела обнаруживается; неизвестный результат отправки не разрешает безопасно переиспользовать nonce; завершенность подтверждается только относительно конкретного checkpoint.

| ID | Требование | Приоритет | Метод проверки |
| --- | --- | --- | --- |
| REQ-TEST-001 | Для каждого P0/P1 требования указать автоматизированный тест либо воспроизводимую ручную процедуру, ожидаемый результат и evidence. | P0 | Матрица трассировки перед выпуском. |
| REQ-TEST-002 | Использовать независимые golden vectors для EIP-712, ABI, blob frame и checkpoint; ожидаемые значения не генерировать проверяемой функцией во время теста. | P0 | Сравнение TypeScript, Solidity и сохраненных векторов. |
| REQ-TEST-003 | Выполнять property и fuzz проверки декодера, идентичности, последовательности и машин состояний с сохранением seed и минимального контрпримера. | P1 | Отчет кампании и regression corpus. |
| REQ-TEST-004 | Покрыть все durable границы producer/publisher/reader/consumer управляемыми crash points. | P0 | Fault matrix, журнал транзакций, итоговое состояние. |
| REQ-TEST-005 | Доказательство blob E2E получить на совместимой паре EL+CL либо выбранной поддерживаемой сети с независимым получением данных. | P0 | Receipt, block roots, commitment и reader verification report. |
| REQ-TEST-006 | Совместимость каждой поддерживаемой комбинации fork/client/SDK/KZG проверять явно; неизвестную комбинацию обозначать unsupported. | P1 | Compatibility manifest и positive/negative probes. |
| REQ-TEST-007 | Измерять NFR на описанном стенде с включенной production durability и auth; сохранять все сырые измерения. | P1 | Отчет нагрузки и параметры хоста. |
| REQ-TEST-008 | Выполнять изолированное восстановление без publisher DB и отдельное backup/restore учение. | P1 | Сравнение eventId, lane cursors, checkpoint и бизнес-состояния. |
| REQ-TEST-009 | Не считать пропущенные, flaky или заблокированные критические проверки успешными. | P0 | Машинный итог CI и реестр дефектов. |
| REQ-TEST-010 | Не использовать реальные пользовательские ключи, production payload или публичную сеть для разрушительных экспериментов. | P0 | Проверка fixtures и конфигурации стенда. |

## 12.2. Уровни, стенды и запуск

| Уровень | Содержание | Среда | Частота и границы вывода |
| --- | --- | --- | --- |
| Unit | Codec, hashing, cost arithmetic, policy, RBAC, transitions, cursor binding. | Процесс с управляемыми clock/RNG/RPC adapters. | Каждый PR; не подтверждает поведение узла Ethereum. |
| Property/model | Последовательности admission/retry/crash/reorg; invariants после каждого шага. | Детерминированный state-machine harness. | PR smoke; полная кампания перед R1. |
| Contract | Вызовы, revert, события, checkpoint signature, blobhash conditions. | Foundry; fork rules явно закреплены. | Каждый PR контракта. Моки blobhash не заменяют настоящий blob E2E. |
| Integration | PostgreSQL, SQLite WAL, S3, API, leases, migrations, outbox/inbox. | Docker Compose с фиксированными image digests. | Каждый PR затронутого модуля; отдельные процессы и реальные durable volumes. |
| Chain E2E | Blob/calldata publication, finalized scan, независимое тело, применение. | Поддерживаемый EL+CL devnet и smoke выбранной сети. | Перед MVP/R1 и обновлением chain dependencies. |
| Fault/DR | Process kill, timeout, lost response, partition, corruption, reorg. | Изолированный devnet, proxy и fault hooks. | Перед R1; критические crash cases также PR. |
| UI/accessibility | Реальный BFF, роли, состояния, клавиатура и неблагоприятные ответы. | Браузерный harness + ручной контроль. | Каждый PR UI; ручная приемка R1. |
| Performance | Admission, scheduler, replay, memory, recovery. | Reference host без конкурирующей нагрузки. | Зафиксированный release candidate; отдельный отчет. |

В репозитории реализации предусмотреть команды `pnpm test:unit`, `test:property`, `test:integration`, `test:e2e`, `test:fault`, `test:compat`, `test:nfr` и `test:ui`; контрактные проверки — `forge test`. Это требования к будущим scripts, а не утверждение, что команды уже существуют. Каждый запуск сообщает commit, config hash, fixtures hash, seed, версии, время начала и завершения. Недоступность внешнего RPC возвращает BLOCKED, а не PASS. Изоляция обеспечивается уникальными database/schema/bucket/chain instance; тест не очищает чужие ресурсы.

Для временных assertions использовать управляемые monotonic clock и head sequence; для restart отдельно восстанавливать durable wall-clock acceptedAt. В live E2E ждать наблюдаемого состояния с конечным timeout; число прошедших секунд не является доказательством finality. Удаление sidecar моделировать управляемым отказом провайдера и архивом; такой тест обозначать simulated pruning, не «проверено спустя 90 дней».

## 12.3. Формат тесткейсов

Таблицы ниже нормативны. «Дано → когда → тогда» соответствует Given–When–Then. В evidence сохранять requestId, eventId, lane, attemptId, txHash, blockHash и state transitions, если они участвуют; payload и ключи по умолчанию редактировать. Результат включает фактические значения assertions, а не только screenshot. Идентификатор с несколькими граничными значениями реализуется параметризованными подслучаями; один успешный подслучай не закрывает весь ID.

### 12.3.1. Подписи, codec, sequence и checkpoint

| Test ID | Дано | Когда | Тогда |
| --- | --- | --- | --- |
| T-PROTO-001 | Фиксированные ключ, domain и Event. | Вычислить digest независимо в TS и Solidity. | Одинаковые payloadHash/eventId и восстановленный producer; эталонные bytes совпали. |
| T-PROTO-002 | Корректная подпись. | По отдельности изменить chainId, registry, appId, поле Event или payload. | Проверка исходной подписи не проходит; событие не становится VALID. |
| T-PROTO-003 | Валидный r/s/v. | Подать high-s, v=0/1, неверную длину, нулевые r/s и другого signer. | Каждая неконформная BB-1 подпись отклонена с объяснимой причиной. |
| T-PROTO-004 | Один envelope. | Опубликовать его blob, calldata и через другого publisher. | Один eventId, отдельные occurrences, один эффект на subscription. |
| T-PROTO-005 | Payload 0, 1, 31, 32, 8192, 8193 bytes. | SDK encoder/admission и record verification с разрешающей либо запрещающей пустоту схемой. | Границы соблюдены; record8193 rejected; нулевая длина зависит от схемы. |
| T-PROTO-006 | ABI массив с 0/1/256/257 records. | Проверить batch с учетом фактической длины. | Empty/257 rejected; допустимый count не отменяет byte cap. |
| T-PROTO-007 | Batch у byte cap. | Проверить максимальный достижимый ABI размер и следующий шаг ABI alignment. | Все bytes сверх 126972 rejected; тест не предполагает достижимость ровно 126972. |
| T-PROTO-008 | Валидные batchBytes. | Изменить offset, length, padding, magic, version, tuple order; добавить хвост. | Bounded rejection; нет зависания, чрезмерной allocation и частичного принятия структуры. |
| T-PROTO-009 | Blob frame 131072 bytes. | Изменить старший byte FE, prefix length, нулевой padding либо усечь тело. | Frame rejected; корректная упаковка восстанавливает исходные batchBytes. |
| T-PROTO-010 | ABI batch с неверными объявленными appId/count/length/context. | Reader сверяет тело с registry log. | Несоответствие сохранено как invalid evidence; metadata не заменяет проверку тела. |
| T-PROTO-011 | Lane с seq=1 и нулевым predecessor. | Внести seq=2 с неправильным previousEventId. | Hash chain не признается непрерывной, consumer не применяет seq=2. |
| T-PROTO-012 | Один eventId и множество повторов. | Повторить receipt, scan, fetch и delivery. | Уникальность события и бизнес-эффекта сохранена; occurrences не теряются. |
| T-PROTO-013 | Две валидно подписанные версии одной позиции. | Вторую найти до либо после первого применения. | Обе доказательные записи сохранены; lane CONFLICT; второго эффекта нет. Уже совершенный эффект явно отражен. |
| T-PROTO-014 | Reader видит seq=12 раньше seq=11. | Позже получить корректный seq=11. | Seq=12 удерживается; затем непрерывный cursor продвигается через 11 и 12. |
| T-PROTO-015 | Checkpoint пустого и непустого lane. | Проверить пары 0/0, 0/nonzero, positive/0, positive/nonzero. | Допускаются только разрешенные baseline пары и валидная подпись. |
| T-PROTO-016 | Finalized checkpoint на N, данные до N−1. | Запросить completeness; затем получить N. | Сначала incomplete с gap; после проверки цепочки complete до N, без обещания неизвестного хвоста. |
| T-PROTO-017 | Совместимые checkpoints на N и N+3. | Получить их в обратном порядке; затем конфликт на N. | Старый совместимый checkpoint не конфликт; несовместимое утверждение сохраняется и блокирует доказательство полноты. |
| T-PROTO-018 | Структурно корректный batch с независимыми lane, одна неверная подпись. | Выполнить record verification. | PARTIALLY_VALID: invalid record изолирован, зависимая lane заблокирована, независимая valid lane может продвигаться. |
| T-PROTO-019 | Две подлинные разрешенные подписи одной позиции; payload одной версии не проходит application schema. | Проверить обе версии. | Equivocation все равно обнаружена: schema validation не отменяет конфликт подписанных утверждений. |
| T-PROTO-020 | Schema file UTF-8, LF, final LF, без BOM. | Вычислить schemaId; затем изменить любой byte, включая перевод строки. | schemaId равен keccak256 точных bytes; измененный файл имеет иной идентификатор. |
| T-PROTO-021 | Bounded canonical ABI содержит payload8193 либо signature64 bytes рядом с независимой корректной lane. | Reader проверяет records. | Только соответствующий record INVALID, batch PARTIALLY_VALID; безопасный parse не делает семантическую ошибку ABI structural failure. |

Классификация T-PROTO-018 требует явной реализации: структурная ошибка ABI/context делает весь batch STRUCTURE_INVALID; проверяемая на уровне record ошибка не должна стирать evidence соседей. Схемная ошибка приложения не превращает правильную подпись в неправильную: причины хранить раздельно, готовность consumer определяется совокупностью проверок.

Для boundary vectors использовать формулу `L=224+Σ(544+pad32(payloadLen))` при 65-byte подписи: одно событие с payload4 занимает800 bytes, с payload8192 —8960 bytes. Ограничение records256 не обещает вместимость256: payload0 допускает максимум232 records по byte cap; payload1..32 —220. Для пустых payload schema должна явно разрешать такой input.

### 12.3.2. Контракт, chain adapter и hardfork

| Test ID | Дано | Когда | Тогда |
| --- | --- | --- | --- |
| T-CHAIN-001 | Корректные параметры и ровно одна blob. | Вызвать publishBlob. | Log содержит правильный versionedHash и metadata; независимый reader подтверждает связь tx/blob. |
| T-CHAIN-002 | Нет blob, две blob, blobIndex≠0, неправильные count/version/length/appId. | Каждый отрицательный вызов отдельно. | Revert; отсутствует успешный registry publication log. |
| T-CHAIN-003 | Calldata batch. | Вызвать реестр и получить transaction input. | Log hash равен keccak256 именно batchBytes; reader использует общий decoder. |
| T-CHAIN-004 | Registry emit для содержимого с неверной подписью. | Транзакция успешно включена. | INCLUDED не становится VALID автоматически; consumer не применяет invalid record. |
| T-CHAIN-005 | Fake log от иного адреса, reverted receipt или подмененный tx hash. | Scanner получает ответ RPC. | Источник отвергнут; scanner cursor не скрывает непроверенный диапазон. |
| T-CHAIN-006 | Нефинальный блок с опубликованным событием. | Devnet делает competing branch. | Occurrence ORPHANED; индекс возвращен к общей ветви; необратимого demo эффекта нет. |
| T-CHAIN-007 | Наблюдавшийся finalized anchor. | Источник возвращает несовместимый finalized branch. | HALT, incident evidence; никакого автоматического выбора «большинством URL». |
| T-CHAIN-008 | Поддерживаемая fork boundary. | Выполнить публикацию перед/на/после activation и restart. | Wrapper, proof API, gas estimate и blob schedule соответствуют активному fork. |
| T-CHAIN-009 | Нет обязательной RPC capability или неизвестный fork. | Startup/preflight. | Capability fail; требующий ее режим не запускается; fallback возможен только при явно поддерживаемом calldata. |
| T-CHAIN-010 | Calldata с разной долей zero bytes и текущим fork. | Сравнить estimate, execution и receipt. | Учтен действующий calldata floor; infeasible gas cap фиксируется как причина, не как цена 0. |
| T-CHAIN-011 | Контракт-посредник вызвал Registry внутренним call. | Reader нашел подлинный registry log, но tx.to не Registry. | UNSUPPORTED_INTERNAL_CALL; unsupported occurrence не принимается за подтвержденный direct-call BB-1 путь и не требует скрытого trace API. |

Основания совместимости: [EIP-4844](https://eips.ethereum.org/EIPS/eip-4844) задает blob transaction/commitment; [EIP-7594](https://eips.ethereum.org/EIPS/eip-7594) меняет сетевую обработку и wrapper с cell proofs; [Fulu P2P specification](https://ethereum.github.io/consensus-specs/specs/fulu/p2p-interface/) описывает соответствующие интерфейсы. [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623) требует fork-aware учета calldata, [EIP-7892](https://eips.ethereum.org/EIPS/eip-7892) — schedule blob parameters. Числовые примеры schedule в EIP не являются конфигурацией выбранной сети.

Compatibility manifest содержит chainId/genesis hash, activation schedule и источник, EL/CL/client versions, SDK/KZG bindings, trusted setup checksum, transaction wrapper, retrieval capabilities и tested block range. Проверяется фактически выбранный путь получения полного blob; поддержка отправки не доказывает возможность получения исторического тела. Для PeerDAS нельзя засчитать старый mock sidecar как end-to-end проверку нового сетевого пути. До обновления зависимостей прогнать golden vectors, live submission/retrieval, cost/nonce и archive regression; до этого комбинация остается unsupported.

### 12.3.3. Crash, неизвестная отправка, archive и доставка

| Test ID | Дано | Когда | Тогда |
| --- | --- | --- | --- |
| T-REL-001 | Producer обновляет business state и outbox. | Kill до commit и после commit до HTTP send. | В первом случае нет обоих изменений; во втором оба восстановлены и отправка повторяется. |
| T-REL-002 | Publisher принимает событие. | Kill до DB commit; после commit до HTTP response. | До commit нет 202; после commit retry находит тот же eventId, без потери и второго задания. |
| T-REL-003 | Publisher готовит tx. | Kill между PREPARED/SIGNED/SUBMITTING и отправкой. | Durable raw tx, hash и nonce согласованы; restart не создает иной payload на этот nonce. |
| T-REL-004 | RPC принял raw tx, ответ потерян. | Timeout и restart. | UNKNOWN; reconciliation находит inclusion либо pending; таймаут не запускает конфликтующую новую отправку. |
| T-REL-005 | RPC ответил accepted, tx долго отсутствует у другого RPC. | Запустить replacement policy. | Проверены account nonce и saved hash; replacement сохраняет nonce, batchBytes/blob и lineage, изменяет только допустимые fee fields. |
| T-REL-006 | Внешняя tx использовала зарезервированный nonce. | Reconciliation обнаруживает другой canonical hash. | Attempt отмечен разрешенным конфликтом nonce либо требует incident; нет фиктивного FINALIZED исходных событий. |
| T-REL-007 | Истек lease старого publisher, новый получил fencing token. | Старый worker отправляет уже подписанную tx. | DB fencing блокирует stale writes; возможное chain inclusion все равно обнаружено и дедуплицировано. |
| T-REL-008 | Consumer начал inbox+business+cursor transaction. | Kill до commit; после commit до ACK. | До commit эффект отсутствует; после commit повторная delivery не повторяет эффект. |
| T-REL-009 | Delivery lease 30000 ms. | Worker молчит; другой получает redelivery; старый шлет ACK. | Stale ACK не изменяет чужой lease; локальная уникальность предотвращает второй эффект. |
| T-REL-010 | Постоянно ошибающийся handler. | Выполнить 10 завершенных неуспешных попыток. | DLQ с reason и attempts; contiguous cursor не проходит через событие. |
| T-REL-011 | Внешний HTTP sink с и без idempotency. | Потерять ответ после применения. | Idempotent sink имеет один эффект; для другого демонстрируется неопределенность, не заявляется exactly-once. |
| T-REL-012 | Сетевой blob недоступен, archive A исправен. | Replay reader с пустой DB. | Тело получено из A и проверено через commitment/versionedHash перед decode. |
| T-REL-013 | Archive A поврежден, B исправен. | Fetch/replay. | A помечен CORRUPT, B проверен; поврежденный объект не становится AVAILABLE. |
| T-REL-014 | Сетевое тело и оба архива недоступны. | Reader доходит до checkpoint. | UNAVAILABLE, точный incomplete range; нет успешного completion или применения пропуска. |
| T-REL-015 | Пустой reader; publisher DB отключена; архив восстановимого диапазона. | Восстановить до finalized checkpoint. | Совпадают eventId, цепочки lane и consumer result; обращения к publisher DB отсутствуют. |
| T-REL-016 | Disk full/DB unavailable/ошибка fsync в изолированном стенде. | Admission или consumer commit. | Нет успешного durable ACK без commit; retry восстанавливает согласованность. Потеря диска не входит в crash RPO=0. |
| T-REL-017 | Нефинальный REVERTED receipt с сохраненными fee/credit deltas. | Reorg удаляет этот receipt, затем найден pending либо другой canonical outcome. | Attempt снова reconciled; прежний receipt не считается finalized оплатой; обратные ledger transitions идемпотентны, credits не начисляются дважды. |

Fault hooks именуются по границам: `outbox.before_commit`, `outbox.after_commit`, `admission.after_commit`, `attempt.after_signed_commit`, `rpc.after_accept_before_reply`, `receipt.before_persist`, `reader.before_cursor_commit`, `consumer.after_commit_before_ack`, `archive.after_upload_before_manifest`. Каждая граница выполняется в трех вариантах: завершение процесса, потеря ответа и повтор операции. После restart проверяются и итоговые данные, и отсутствие необоснованного перехода состояния. Недостаточно проверять только число строк.

### 12.3.4. Планировщик и бюджет

| Test ID | Дано | Когда | Тогда |
| --- | --- | --- | --- |
| T-SCH-001 | Старый createdAtMs, новое durable acceptedAt. | Admission и расчет deadline. | Deadline зависит от acceptedAt и сохраненной policyVersion. |
| T-SCH-002 | Срочный descendant за обычным predecessor. | Наступает dispatch guard. | Выбран непрерывный prefix; effective deadline включает потребность descendant. |
| T-SCH-003 | Producer разделил поток на 100 streamId. | Сравнить обслуживание с одним stream при той же нагрузке. | Дополнительная доля не создается; fairness агрегируется по producer. |
| T-SCH-004 | Постоянно ожидают urgent и ordinary, нормальная capacity. | Много dispatch rounds. | Reservation 20% и borrowing соответствуют policy; normal marginal bytes списывают DRR deficit, urgent EDF bytes учитываются отдельно. |
| T-SCH-005 | Urgent пытается занять весь admission. | Исчерпать tokens. | Новая urgent нагрузка ограничена; причина refusals видна; система не обещает невыполнимые deadlines. |
| T-SCH-006 | Fee quote старше двух observed heads. | Cost wait decision. | Нет оптимистичного WAIT на stale quote; причина и примененный fallback записаны. |
| T-SCH-007 | Размеры у предела blob/record cap. | Candidate packing. | Actual ABI bytes в пределах cap; bounded rows scanned; неподходящий record не повреждает prefix. |
| T-SCH-008 | Attempt PREPARED, затем cancel/revert/UNKNOWN. | Обновить deficit и budget. | Credit списан один раз; CANCELLED только до durable SIGNED; finalized revert возвращает credit/events, gas expense остается. Nonfinal revert держит reservations; UNKNOWN сначала reconciled. |
| T-SCH-009 | Разные fee caps и одинаковый receipt. | Calculate actual cost. | Стоимость одинакова и равна receipt formula; reservation и debit не смешиваются. |
| T-SCH-010 | Бюджет меньше feasible публикации. | Наступает deadline. | Budget blocked/SLO miss явно видны; нет незаписанной отправки сверх принятой policy. |
| T-SCH-011 | Одинаковые inputs, clock, seed, config. | Повторить deterministic replay. | Совпадают решения, batches и tie breaking; wall time машины не влияет на симуляцию. |
| T-SCH-012 | Admission/head/deadline события на одном timestamp. | Scheduler tick и restart. | Документированный порядок стабилен; событие не теряет deadline, wait step≤1000 ms. |
| T-SCH-013 | Scan budget ограничен, deficit пока недостаточен; отдельный due head находится вне DRR page. | Несколько ticks, включая restart и empty plan. | Cursor/earned quantum сохраняют progress без attempt; пустой batch не кодируется; indexed global deadline запрещает ложный WAIT. |
| T-SCH-014 | Predictor имеет4 rate bins/2 fee heads, затем5/3; future trace скрыт. | Рассчитать WAIT и повторить с теми же input. | До warmup WAIT ради экономии запрещен; после него rational EWMA/horizon/ceil/5% threshold соответствуют точной формуле05 без float wei. |

### 12.3.5. API, storage, security и UI

| Test ID | Дано | Когда | Тогда |
| --- | --- | --- | --- |
| T-API-001 | Корректный новый envelope. | POST; затем точный retry. | 202 после durable commit, затем 200 с тем же eventId. |
| T-API-002 | Envelope и чужой Idempotency-Key. | POST. | 409 IDEMPOTENCY_KEY_MISMATCH, никаких новых business records. |
| T-API-003 | Тот же lane/sequence с другим eventId. | POST. | 409 SEQUENCE_CONFLICT; сохранено evidence и заблокирован конфликт. |
| T-API-004 | Неизвестный predecessor. | POST, затем передать predecessor и retry. | Сначала 409 PREDECESSOR_UNKNOWN; после непрерывной durable цепочки допустим admission. |
| T-API-005 | uint64 выше 2^53, max uint64, overflow и числовой JSON uint64. | Serialize/parse. | Decimal strings сохраняются точно; неправильный тип/overflow rejected. |
| T-API-006 | Неизвестное поле, null, mixed-case bytes, неправильная bytes32. | Write API. | Соответствующая schema validation; адрес нормализуется согласно контракту API. |
| T-API-007 | Oversized body/payload, превышенный producer/global backlog. | Запрос на каждой границе. | 413/429/503 по причине; размер/счетчики не обходятся concurrency. |
| T-API-008 | Cursor снимка с filters. | Подменить cursor, фильтр или sort; писать новые records. | Подмена rejected; pagination исходного снимка стабильна. |
| T-API-009 | Медленный SSE клиент и более 1000 hints. | Переполнить buffer/reconnect. | Контролируемое disconnect; durable poll восстанавливает события, SSE не служит ACK. |
| T-API-010 | Error handler для parser/DB/RPC. | Инъецировать exception с секретной строкой. | Одинаковый envelope с requestId; token/secret/raw payload не раскрыт. |
| T-DATA-001 | Два concurrent writer одного eventId. | Commit одновременно. | Один canonical event; duplicate response корректен; нет silent overwrite. |
| T-DATA-002 | Два eventId одной позиции. | Commit race. | Уникальность не теряет conflict evidence; lane помечена спорной. |
| T-DATA-003 | Consumer обновляет cursor отдельно от scan cursor. | Пропустить sequence при успешном scan. | Scan может расти; contiguous cursor остается перед gap. |
| T-DATA-004 | Reader DB role. | Попытаться прочитать publisher schema; consumer пишет reader schema. | Permission denied; нормальный workflow продолжает работать. |
| T-DATA-005 | Предыдущая schema version и реальные fixtures. | Migration, restart, повтор migration. | Сохранены identifiers/occurrences/policies; idempotent deploy; неразрешенная downgrade запрещена. |
| T-DATA-006 | Backup с manifest/checksum и новые события после него. | Restore в пустые volumes и reconcile chain. | Измерены фактические RPO/RTO; найден пропуск вне backup, без заявления RPO=0 для disk loss. |
| T-DATA-007 | Retention job и объект младше 90 дней. | Запустить политику очистки. | Raw blob не удален; protected recovery range и experiment copies сохранены. |
| T-DATA-008 | Clock rollback и policy update после admission. | Restart и recalculation. | Сохраненные acceptedAt/deadline/policyVersion не заменены новым значением молча. |
| T-SEC-001 | API keys с app/producer/scope ограничениями. | Запросить чужие данные/submit/admin. | Deny; подпись не расширяет API scope, API key не заменяет подпись. |
| T-SEC-002 | Неавторизованный producer/epoch с правильной ECDSA. | Reader и consumer verification. | Происхождение распознано; authorization failed; эффекта нет. |
| T-SEC-003 | Production config без auth/секрета/chain binding. | Startup. | Fail closed с понятной ошибкой; dev defaults не включаются автоматически. |
| T-SEC-004 | Viewer и benchmark_runner session. | Operator/owner mutation через BFF/API напрямую. | Deny в backend; скрытая кнопка не считается контролем доступа. |
| T-SEC-005 | Payload содержит HTML/script, SQL и управляющие символы. | UI/log/query rendering. | Данные экранированы; SQL параметризован; log injection не меняет структуру записей. |
| T-SEC-006 | Подмененный archive URL/redirect и пользовательский endpoint. | Fetch. | Только разрешенные destinations; закрытые сети/metadata endpoints недоступны через пользовательский ввод. |
| T-SEC-007 | POST через чужой origin и истекшая session. | BFF mutation/replay. | Session/CSRF/origin policy работает; credentials не появляются в localStorage. |
| T-SEC-008 | Тысячи malformed запросов и дорогих подписей. | Ограниченный stress. | Rate/body/concurrency limits действуют до истощения памяти; ресурсы bounded. |
| T-SEC-009 | Атакующий подает чужую lane position с неверной подписью/domain либо unauthorized producer. | Admission/scan conflict detection. | Invalid input не блокирует чужую lane как equivocation; evidence причины отказа сохраняется. |
| T-UI-001 | INCLUDED/FINALIZED/INVALID/UNAVAILABLE/CONFLICT состояния. | Открыть карточку события. | Раздельно показаны оси, причины и допускаемые действия. |
| T-UI-002 | Checkpoint с отсутствующим телом. | Открыть completeness view. | Видны диапазон, checkpoint и gaps; нет зеленого complete. |
| T-UI-003 | Продублированная публикация. | Открыть event details. | Один event, несколько occurrences, один local effect; транспорт каждой occurrence виден. |
| T-UI-004 | Слабая сеть, 429/503 и stale API данные. | Навигация/повтор. | Loading/error/stale состояния понятны; mutation не дублируется бесконтрольно. |
| T-UI-005 | Operator меняет policy/budget. | Confirm и API error/success. | Audit/config version видны; failure не изображается успехом; принятые deadlines сохраняются. |
| T-UI-006 | Клавиатура, узкий экран, 200% zoom. | Полный основной сценарий. | Фокус виден, формы подписаны, таблицы доступны, цвет не единственный носитель статуса. |

## 12.4. Property, fuzz и ограничения ресурсов

Генераторы создают валидные деревья input, затем применяют одиночные и комбинированные мутации. Свойства: `decode(encode(x)) = x` для допустимого x; canonical bytes уникальны; blob/calldata дают одинаковый eventId; изменение подписанного поля меняет digest; примененный cursor всегда непрерывен; число локальных effects равно числу уникальных применимых событий; UNKNOWN никогда не превращается в CANCELLED только по elapsed time; сумма бюджетных переходов воспроизводится из ledger.

Отдельно fuzz ABI offset/length arithmetic, UTF-8/hex/decimal parsing, limits вокруг 2^32/2^53/2^64, frame boundaries, signature parser, corrupted archive response, cursor tokens и state-machine event ordering. Проверять метаморфные свойства: добавление duplicate occurrence не меняет consumer state; перестановка независимых lane сохраняет множество результатов; добавление stream одному producer не увеличивает вес; время будущих fee points недоступно decision engine.

Проектный минимум кампании перед R1: 10000 примеров на property, 100000 state-machine actions суммарно по seeds, по 30 минут fuzz для decoder/API parser/transition harness. PR smoke может быть короче; бюджеты не являются доказательством отсутствия ошибок. Любой crash/OOM/unhandled rejection/несовпадение сохраняется, минимизируется и добавляется в regression. Line coverage публикуется как диагностический показатель; процент покрытия не заменяет перечисленные инварианты. Для подписи, decoder и consumer transaction требуются targeted mutation cases с ожидаемым падением теста при удалении проверки.

## 12.5. NFR-проверки

| Test ID | Дано / нагрузка | Измерение | Критерий |
| --- | --- | --- | --- |
| T-NFR-001 | 4 vCPU, 8 GiB RAM, SSD; auth/WAL/fsync включены; 20 producer, payload≤1024, concurrency 32; 60 s warmup + 10 min measurement. | 100 новых durable accepted events/s, server admission latency, CPU/RSS/IO/DB waits; duplicate не считается новым admission. | p95 admission≤250 ms; требуемый admission rate выдержан без скрытого reject/потери. RPC latency не входит, подпись и DB commit входят. |
| T-NFR-002 | 100000 durable queued, минимум 20 producer с соблюдением cap5000; worst-case payload mix; 600 ticks. | Полная длительность tick, rows examined, candidate bytes, RSS/heap. | p95 tick≤100 ms; payload всей очереди не загружается в RAM. Slow ticks и scan limits приведены. |
| T-NFR-003 | Исправная DB, сохраненные queue/nonce/cursors. | Kill/restart сервисов; время до ready и безопасного продолжения. | Demo RTO≤60 s; committed данные сохранены; readiness не выставлен до reconciliation. |
| T-NFR-004 | 24-hour backup policy, изолированное восстановление. | Последний восстановимый commit и время до verified service. | Backup DR RPO≤24 h и RTO≤4 h; фактическое покрытие данных/ключей/архива перечислено. |
| T-NFR-005 | Глобальный cap, hot producer, slow RPC/S3 и burst сверх capacity. | Отказы, retained queue, memory, deadlines, drain. | Bounded ресурсы и объяснимые отказы; нет обещания 100/s либо deadline при исключенных предпосылках. |

Нагрузочный клиент работает open-loop с записанными intended send times: задержка клиента не уменьшает незаметно offered load. Если concurrency cap32 исчерпан, фиксируются backlog клиента и задержка до отправки. Задаются placement БД/сервисов, CPU model, disk type, container limits, system load и сборщик метрик. В отчете раздельны server latency и producer-created→dispatch. Одно успешное измерение не распространяется на другое железо, production Ethereum throughput или публичный RPC.

## 12.6. Evidence и дефекты

Evidence содержит test ID, requirement IDs, commit/config/fixture hashes, environment manifest, seed, assertions, elapsed time, sanitized logs, SQL consistency checks и chain references. Для отрицательного сценария требуется доказательство отсутствия эффекта и ожидаемая причина отказа. Скриншоты служат дополнением для UI.

Severity: S0 — потеря durable data, unauthorized effect, двойное локальное применение, нарушение подписи/commitment/finality, утечка ключа; S1 — недоступность основного сценария, необъяснимый конфликт nonce, невосстановимость архива/backup; S2 — ограниченный дефект с описанным обходом; S3 — косметика. S0/S1 и любой непройденный обязательный invariant блокируют выпуск. Повтор flaky теста разрешен для диагностики, но не стирает первый результат; устраняется причина либо gate остается BLOCKED.

Основа подписи и domain separation — [EIP-712](https://eips.ethereum.org/EIPS/eip-712). Защита от повторного бизнес-применения обеспечивается проектными inbox/sequence правилами BB-1 и проверяется отдельно: сама EIP-712 не предоставляет прикладную защиту от replay.


## 12.7. Проверки локального прикладного контура и облачной БД

Следующие 24 сценария конкретизируют существующие требования [главы 24](docs/24_LOCAL_CRUD_AND_CLOUD.md); они не меняют исходный набор протокольных тестов и не добавляют новый scope R1. Указанные в последней колонке REQ IDs сохраняют соответствие матрице §24.9. Каждый сценарий может иметь несколько параметризованных прогонов, но его ID остаётся неизменным.

**Начальный статус всех сценариев — NOT_RUN.** Этот документ задаёт проверки и сам по себе не подтверждает работоспособность реализации. В evidence записывать фактические PASS/FAIL/BLOCKED/NOT_RUN, причину отсутствующего прогона, commit и configuration hashes, версии миграций, fixtures/seed, роли и scope без секретов, шаги, утверждения и ссылки на реальные результаты. При отсутствии реализации, реальной общей PostgreSQL, подтверждения второй физической машины, fault injection или restore drill соответствующее утверждение нельзя объявлять проверенным. Mock и browser cache не заменяют серверную PostgreSQL в T-CLOUD-001/008/012. SQL assertions подтверждают результат действий через API/UI и не подменяют пользовательскую демонстрацию CRUD.

Для этих сценариев действует топология §24.1–24.2: машина A размещает сервер и настоящую PostgreSQL, физически другая машина B обращается к серверу через HTTPS UI. Такой стенд достаточен; hosted provider, третий узел и конкретная пара типов устройств «ноутбук + телефон» не обязательны. Общая `bb_cloud` остаётся логически отделённой от protocol stores по schema/roles/pools и миграциям; TLS с CA/hostname verification, RLS, CAS и отдельный restore сохраняются при совместном размещении. Подтверждённый владельцем прежний двухмашинный запуск записывается с источником `USER_CONFIRMED`; это факт топологии, а не новое измерение visibility/RPO/RTO или автоматический PASS всех сценариев. Однокомпьютерные fixtures сохраняют фактическое число физических машин; эмуляция mobile viewport проверяет адаптивность UI, но не создаёт вторую машину.

| ID | Given | When | Then/evidence |
|---|---|---|---|
| T-APP-001 | Чистая и предыдущая поддерживаемая версия producer SQLite; закреплённая SQLite, разрешённый manifest, существующие business jobs, отдельная fixture с конфликтующим jobId; актуальный локальный backup. | Применить миграцию drafts/reservations/receipts/audit/snapshots; проверить backfill и ограничения. Создать и изменить draft через API/UI, перезапустить процесс и прочитать его снова. В отдельном каталоге восстановить backup штатным способом и проверить восстановленные записи. | WAL/FULL/foreign_keys и STRICT согласно закреплённой версии подтверждены; draft, revision, reservation, audit и receipts переживают restart; восстановлены индексы и связи без межбазовых FK. Backfill включает прежние business jobs, конфликтная fixture останавливает миграцию без скрытого выбора победителя. Некорректные bytes/числа/state/revision не записываются; нет потери uint64. Evidence: migration checksums, safe schema/config dump, до/после restart и restore, фактический outcome. Покрывает REQ-APP-001/014. |
| T-APP-002 | Авторизованный пользователь с jobs:read/jobs:write и разрешённым app; рабочий интерфейс с Jobs, Workspace, Users и тремя исходными разделами. | Через кнопки и ссылки открыть список, создать draft, прочитать persisted detail, изменить business fields/title, сохранить, обновить страницу и удалить DRAFT. Пройти back/forward и переходы между исходными разделами; повторить основной путь на desktop и узком mobile viewport, явно указав реальные устройства и применение эмуляции. | Create/Read/Update/Delete выполняются через UI и соответствуют состоянию SQLite; после reload отображаются сохранённые значения, после удаления строка отсутствует. Нет необходимости вручную вводить URL; modal не считается самостоятельным экраном. Исходные Streams/Events/Benchmark остаются доступны по роли; R1 Benchmark не является пустой заглушкой. Evidence: последовательные screenshots каждого действия с безопасными данными, API operation IDs, SQL assertions после действий. Покрывает REQ-APP-002/016. |
| T-APP-003 | Один DRAFT и отдельный опубликованный PUBLISHED draft с outbox/business job; сохранены исходные counts/hashes signed events, occurrences, inbox и evidence. | Удалить DRAFT с текущей revision; выполнить прямой GET и повтор DELETE с исходным ключом. Попытаться изменить и удалить PUBLISHED через UI и прямой API; повторить запрос с новым ключом. | Физически удалены только DRAFT и его draft reservation; остаются sanitized receipt/audit, повтор не создаёт второе удаление или audit. GET удалённой строки не возвращает содержимое. PUBLISHED PATCH/DELETE возвращают 409 DRAFT_ALREADY_PUBLISHED; publishedEventId, business/outbox и вся immutable history неизменны. Нет cascade к protocol/research данным. Evidence: строки до/после, безопасные responses и отрицательные assertions. Покрывает REQ-APP-003/009. |
| T-APP-004 | Два клиента видят один DRAFT revision r; подготовлены отдельные fixtures для гонок update/update, update/delete, update/publish и delete/publish. | Синхронно отправить конкурирующие команды с разными idempotency keys и одинаковой expectedRevision; затем перечитать draft/receipt. Отдельно проверить отсутствующую, неверную и исчерпанную revision. | Ровно один допустимый переход побеждает; второй не перезаписывает результат. Stale revision даёт 409 REVISION_CONFLICT, победивший publish запрещает последующие edit/delete, победивший delete оставляет publish без ресурса. Update перед publish требует нового осознанного publish с актуальной revision. Нет частичного выделения sequence/business/outbox при проигрыше; revision не переполняется, исчерпание даёт REVISION_EXHAUSTED. Evidence: барьер конкурентного запуска, responses, итоговые revision/row counts и UI сохранённого несохранённого ввода. Покрывает REQ-APP-004. |
| T-APP-005 | Один управляемый JobCatalog SQLite со всеми его UI lanes; исходные demo, seed и benchmark пути используют общий helper; внешние producer fixtures имеют отдельные namespaces. | Конкурентно создать одинаковый app/jobId через UI и reference producer path; изменить jobId на занятый; опубликовать draft; попробовать повторно использовать его jobId; удалить другой DRAFT и использовать освобождённый ID. Выполнить «Создать новый черновик на основе» для PUBLISHED. | В границе локального каталога одна reservation охватывает drafts и business jobs, победитель один, конфликт даёт JOB_ID_EXISTS без второго business event. Publish атомарно переводит reservation в business-owned; опубликованный ID не освобождается. Удалённый DRAFT освобождает только собственный ID. Clone имеет новый draftId/jobId, DRAFT revision 1 и отсутствующий publishedEventId. Evidence показывает общую helper-транзакцию и явные внешние namespaces; глобальная уникальность между независимыми БД не заявляется. Покрывает REQ-APP-005/009. |
| T-APP-006 | DRAFT с готовой lane; crash harness на каждой границе publish transaction и response; signer временно остановлен; актуальный backup и изолированный каталог для restore. | Прервать процесс до commit и после commit до HTTP response; повторить исходный key/body, выполнить command lookup и restart. Проверить publish при исчерпанной outbox quota. Восстановить локальные данные из backup по штатной процедуре и проверить согласованность immutable полей до разрешения новых sends. | До commit нет частично сохранённого business/outbox/lane head/draft state/reservation/receipt; после commit всё сохранено, ровно один eventId/sequence, outbox PENDING_SIGNATURE. Success не предшествует durable commit; неизвестный outcome не называется rollback. Повтор находит тот же результат, quota failure не выделяет позицию. Signer/cloud/RPC ожидания не удерживают SQLite transaction. Restore сохраняет связанный набор записей, digest и audit; применяются исходные recovery gates. Evidence: failpoint IDs, SQL consistency checks, responses, timeline и restore report. Покрывает REQ-APP-006/014/017. |
| T-APP-007 | Разрешённый draft, общий BB-1 protocol package, закреплённые schema bytes/hash и исходные signature vectors; отдельные fixtures отличаются только title/cloud metadata; полный publisher/reader/consumer стенд. | Выполнить publish, подпись сохранённого digest и доставку; оборвать response, повторить отправку, перезапустить signer/producer и дождаться разрешённых protocol состояний. Сопоставить payload/envelope с исходными vectors и применить событие consumer. | JobCreated содержит ровно прежние schema fields; title/profile/notes не подписываются. Domain, schemaId, payload bytes, createdAtMs, sequence, previousEventId и eventId не пересоздаются при transport retry; после READY_TO_SEND сохранена выбранная подпись. Consumer применяет единственный business effect только для verified/finalized/authorized/contiguous event по прежним правилам. Evidence: hashes и безопасные envelope references, vector assertions, event/occurrence/inbox/cursor связи; фактическая chain среда обозначена честно. Покрывает REQ-APP-007/018. |
| T-APP-008 | Подготовлены create/update/delete/publish команды с UUID keys, текущие grants и persisted receipts; есть удалённый draft и сценарий потери response/неизвестного commit. | Для каждого вида команды отправить параллельные exact retries, затем тот же key с иным body/revision/reason/path. Перезапустить service и повторить исходный запрос; повторить create после последующего удаления; отозвать app permission перед lookup/replay. | UNIQUE(actor,key) и canonical request hash дают один эффект и одну команду; exact replay возвращает исходный status/outcome metadata и тот же operationId, mismatch даёт 409. Unknown outcome восстанавливается lookup или тем же key/body, без нового sequence. Удалённый draft не воскресает, replay помечает resourceDeleted; receipts не копируют title/business payload. Текущая авторизация проверяется даже для старого receipt, отозванный scope не позволяет прочитать outcome. Evidence: concurrency trace, безопасные receipts, отсутствие дубликатов и raw draft contents. Покрывает REQ-APP-008/017. |
| T-APP-009 | Bootstrap owner и пользователи owner/operator/viewer/benchmark_runner; default jobGrants пуст; разрешённые и чужие app/lane/epoch/class; внутренний producer endpoint. | Через Users создать account, выдать ограниченные scopes/jobGrants, выполнить первый login и смену пароля. Проверить разрешённый publish, затем изменить grants/disable account и повторить запрос старой session. Отправить cross-app/direct API requests, поддельные actor headers, отсутствующий CSRF/неверный Origin; проверить доступность private producer port извне course узла. | Owner onboarding работает без public signup; смена пароля и grants отзывают прежние sessions, default empty grants запрещают publish. jobs:publish не расширяет manifest/lane/class scope, BFF credential не повышает роль. Viewer/benchmark_runner не получают write автоматически; чужие IDs не раскрываются. Service interface принимает только аутентифицированный trusted context и недоступен browser/internet напрямую. Evidence: role matrix, безопасные screenshots с закрытыми паролями, revoke assertions и network reachability report. Покрывает REQ-APP-010/015. |
| T-APP-010 | Действующий draft и управляемые задержки signer, admission, chain inclusion/finality и reader ingestion; полный consumer. | Опубликовать через UI; последовательно снять задержки, переходить в Explorer и отслеживать локальную команду, outbox, admission receipt, occurrences и consumer result. | Ответ 202 локального publish означает только committed command/outbox. UI отдельно показывает local commit, PENDING_SIGNATURE/READY_TO_SEND, durable admission, dispatch, inclusion и finality; отсутствие события у reader объясняется ожиданием обнаружения. Ни кнопка publish, ни cloud note не создают verified/finalized badge. Завершённый end-to-end прогон содержит фактический eventId и связь с consumer effect; при незавершённой сети отражается действительное состояние. Evidence: screenshots каждого этапа, status timeline и корреляция operation/event/delivery IDs. Покрывает REQ-APP-011/018. |
| T-APP-011 | Исправны local PostgreSQL, producer SQLite, BFF/auth и исходные protocol services; cloud dependency реально недоступна на тестовом стенде. | Заблокировать соединение BFF с cloud и подтвердить отказ remote read/write; через существующую и новую local session выполнить local create/read/update/delete и publish при разрешённых локальных условиях. | Local CRUD и outbox commit продолжают работать; новая локальная аутентификация не зависит от cloud. UI показывает cloud outage отдельно; local command не ожидает remote transaction и не выдаёт cloud failure за локальный rollback. Publisher/reader/consumer сохраняют прежние safety gates. Evidence: измеренная недоступность cloud, реальные local operation IDs, персистентные изменения и временная шкала без распределённой ACID. Покрывает REQ-APP-012. |
| T-APP-012 | Формы и прямой API; fixtures границ title/jobId/executorId/requestedUnits/serviceClass/body size, draft/outbox quotas, revision; snapshots для DRAFT и PUBLISHED. | Подать unknown/immutable fields, invalid decimal/bytes/manifest lane, переполнение границ и большой body; вызвать 409/429/503. Создать snapshot на границе и сверх 10000 rows/16 MiB, включая PUBLISHED, проверить expiry и principal/filter binding, попытаться открыть более четырёх активных snapshots. | Server validation действует независимо от формы; constraints и configured quotas не обходятся, ошибки безопасны и не содержат SQL/secret. Несохранённые поля остаются в памяти формы, не изображаются persisted. Превышение snapshot bound даёт 413 SNAPSHOT_TOO_LARGE без тихого усечения; TTL 300 s, лимиты и scope применяются к любому state. UI предлагает уточнить фильтр/повторить допустимую команду, а не бесконтрольно создавать новые keys. Evidence: boundary matrix, bounded resource observations, responses и screenshots. Покрывает REQ-APP-013. |
| T-CLOUD-001 | Course deployment с CLOUD_ENABLED=true и настоящей общей PostgreSQL на серверной машине A либо у hosted provider; `bb_cloud` логически отделена от local protocol PostgreSQL/SQLite и исходных RPC/S3; физически другая машина B обращается к BFF. | Через BFF сохранить cloud record и повторно прочитать его с B после restart BFF и очистки browser cache; сверить migration revision и место фактического хранения с deployment record. | Данные находятся в серверной прикладной PostgreSQL, а не в mock/localStorage/RPC/S3; совместное размещение сервера и БД на A, включая контейнер PostgreSQL, допустимо. Evidence содержит redacted server deployment metadata либо provider project metadata, дату, роли A/B, migration checksums, resource/revision IDs и фактическое чтение через BFF. Источник подтверждения топологии указан отдельно от текущего прогона. Если БД не развёрнута или прогон отсутствует, соответствующая проверка имеет NOT_RUN/BLOCKED, без вымышленных latency/success. Покрывает REQ-CLOUD-001/018. |
| T-CLOUD-002 | Чистая и предыдущая поддерживаемая версия bb_cloud, отдельные migration/runtime/provisioning roles и local DB, фиксированные migration checksums. | Выполнить cloud migrations отдельно от local; проверить workspaces/workspace_apps/memberships/profiles/saved_views/event_notes/receipts/audit, constraints, indexes, RLS/grants и совместимость версии. Повторить миграцию, проверить checksum mismatch и восстановленную схему в изолированной БД/инстансе либо отдельном provider project. | Схема и ledger соответствуют §24.5; корректны composite workspace/app и membership/profile связи, normalized context, revision и sanitized result metadata. Нет FK в local control/reader, нет credentials в cloud rows; повтор не дублирует данные. Несовместимость/изменённый checksum не обходятся молча. Migration owner не применяется для runtime RLS проверки. Evidence: schema/grants diff, checksum ledger, безопасные data assertions и отдельный restore review. Покрывает REQ-CLOUD-002/015. |
| T-CLOUD-003 | Закреплённый driver, настоящий PostgreSQL endpoint на A либо у provider и проверенный CA/hostname; runtime/provisioning/migration credentials разделены; negative TLS fixtures и безопасные canary secrets. | Выполнить нормальное TLS-подключение, затем запросы с неверными CA/hostname и запрещённым plaintext/downgrade вариантом. Под runtime role проверить owner/superuser/BYPASSRLS/DDL/SET ROLE/TRUNCATE запреты; проверить разделение provisioning и migration доступа. Просканировать browser bundle/DOM/network responses, логи и учебные артефакты на server secrets. | Только проверенное TLS соединение допускается; нет rejectUnauthorized:false или silent plaintext fallback. Обычная роль не может повысить привилегии либо изменить membership/workspace/immutable ownership columns; migration DSN отсутствует в runtime pools. Cloud DSN/passwords и server canaries не оказываются в DOM/bundle/responses/logs/screenshots/ZIP. Evidence: TLS failure reasons без DSN, role capability checks, redaction scan; реальные секреты в отчёт не включаются. Покрывает REQ-CLOUD-003/013. |
| T-CLOUD-004 | Две installations, несколько workspaces/apps, active/disabled memberships, private/shared views, notes и scoped owner; реальные runtime SQL role и BFF sessions с разными grants. | Через BFF и parameterized SQL с установленным серверным context выполнить разрешённые и чужие SELECT/INSERT/UPDATE/DELETE, direct ID lookup, смену owner/workspace/app/visibility, scope подмену в filters и request body. Проверить owner moderation shared и чтение чужого PRIVATE; повторить без/с некорректным context. | RLS и BFF пересекают installation, active membership, allowedAppIds и workspace_apps; own profile/private view доступны только владельцу. Scoped owner модерирует разрешённое shared с audit/reason, но не читает чужое PRIVATE. WITH CHECK и column privileges блокируют перенос/подмену ownership/context; client headers/body не создают authority. Нет recursive policy failure, чужих counts или утечки по ID; missing context даёт deny. Typed saved filters не расширяют app/payload scope. Evidence: полная role/scope matrix и negative assertions под runtime, не migration owner. Покрывает REQ-CLOUD-004/011. |
| T-CLOUD-005 | Pool принудительно ограничен одним соединением; actors A/B из разных scopes, разрешённый moderation context только у A; предусмотрены commit, rollback, query failure/timeout и отмена запроса. | Попеременно обслужить A и B на том же connection, после каждого завершения начать новый запрос; выполнить отдельный запрос без actor context, затем изменить local grants A и повторить его запрос. | SET LOCAL context действует только внутри текущей transaction: actor/installation/apps/role/moderation не переходят к следующему пользователю после commit/rollback/ошибки. B получает только свой scope, запрос без context — deny; новый запрос использует актуальные local grants. Pool освобождён безопасно, connection с незавершённым состоянием не используется как чистый. Evidence: sanitized transaction/connection trace и negative row assertions, без токенов. Покрывает REQ-CLOUD-005. |
| T-CLOUD-006 | Cloud mutation для profile/view/note с UUID key, текущими permissions и remote receipts; harness параллельных запросов и разрыва соединения на COMMIT. | Отправить одновременно одинаковые key/body, затем тот же key с изменённым body/path/revision/reason. Разорвать response после commit и соединение при неопределённом commit; повторить тот же запрос в новой transaction. Удалить ресурс и повторить прежнюю команду; отозвать membership/app permission до replay. | Business DML и receipt фиксируются вместе, эффект один; unique-key loser rollback и receipt lookup не превращаются в необработанный 500. Mismatch даёт 409, unknown outcome — 503 OUTCOME_UNKNOWN с безопасным same-key recovery. operationId/status/result metadata стабильны; receipt не содержит note body/profile values/filters. После DELETE ресурс не воскресает, возвращается resourceDeleted; текущие permissions проверяются до outcome выдачи. Evidence: concurrent trace, transaction failpoints, row counts и sanitized receipts. Покрывает REQ-CLOUD-006. |
| T-CLOUD-007 | Два устройства/клиента прочитали одинаковую revision profile/view/note; разрешены их выбранные действия; UI содержит несохранённый текст. | Одновременно выполнить PATCH/PATCH и PATCH/DELETE с одинаковой expectedRevision и разными keys; после конфликта перечитать данные и осознанно повторить с новой revision. Перелистывать live list при параллельных изменениях. | Один переход принят, второй получает 409 REVISION_CONFLICT без last-write-wins и скрытого resurrection. Текущая revision раскрывается только в разрешённом scope; UI сохраняет локальный несохранённый ввод и предлагает сравнить/обновить. Cloud list обозначен consistency=LIVE, refresh начинает новую выдачу, ID дедуплицируются; изменяющийся список не используется как immutable research snapshot. Evidence: responses/revisions, screenshots конфликта и итоговые rows. Покрывает REQ-CLOUD-007. |
| T-CLOUD-008 | Две физически разные машины A и B открывают один HTTPS origin; сервер и настоящая общая PostgreSQL могут находиться на A, B является клиентом; тот же account для profile и разрешённые accounts для shared view/note; cache очищен. | Через UI на A изменить profile, создать/изменить shared view/note, получить commit metadata; на B выполнить refresh и отдельный прогон active polling. Повторить после restart BFF/очистки cache. С B в согласованной сети проверить web origin и недоступность приватных DB/producer/signer/admin ports. | B читает те же persisted IDs/values/revisions из серверной DB; private profile не раскрывается другому account. При исправной сети измеренный visibility target ≤10 s; manual refresh делает no-store чтение через BFF, а polling соблюдает interval. Доступен HTTPS UI, private local services не опубликованы; browser не соединяется с SQL напрямую. Evidence: timestamped наблюдения A/B, реальные revisions, network topology и измеренная latency, отдельно отмеченные невыполненные шаги и предоставленное владельцем подтверждение прежнего запуска. Две вкладки одного компьютера не выдаются за две физические машины; третий хост и телефон не требуются. Покрывает REQ-CLOUD-008/016/018. |
| T-CLOUD-009 | Полный стенд с имеющимися cloud rows, активными local drafts, publisher attempts/reconciliation и consumer; наблюдаются health/latency/pool метрики. | Реально нарушить cloud connectivity на тестовом стенде, вызвать чтение/запись и timeout, продолжить local operations, затем восстановить connectivity и выполнить same-key recovery/refresh. Проверить bounded retries с jitter и общий HTTP deadline. | UI показывает UNAVAILABLE/DEGRADED и stale timestamp, не success; unsaved данные остаются в памяти. Local CRUD, publisher reconciliation, reader и consumer не остановлены из-за cloud; local SQL locks не удерживаются на remote ожидании. Connect/statement пределы 5 s, HTTP budget 10 s и не более трёх attempts соблюдаются с учётом оставшегося бюджета; нет бесконечного retry/pool роста. После восстановления исход команды выясняется безопасно, метрики/lastSuccessAt обновляются. Evidence: реальный outage timeline, latency/error/pool данные и неизменность protocol invariants. Покрывает REQ-CLOUD-009/017. |
| T-CLOUD-010 | Notes/views для известных reader events, событие временно отсутствует в reader projection, invalid/unknown filter schema, XSS/HTML fixtures и непривилегированный пользователь без payload:read. | Создать и прочитать допустимую note, попытаться добавить HTML/исполняемый input и неизвестные filter fields/versions, применить saved view, удалить note/view; сделать reader временно недоступным. Попробовать передать VALID/FINALIZED/cursor/signed fields в cloud mutation. | Notes отображаются как plain text, HTML/unknown mutation fields отвергаются; нет исполнения script/fetch/tool calls. Unknown filter version read-only с ошибкой совместимости, scope повторно проверяется при применении. Новая note требует доступного event metadata; существующая при недоступном reader помечена без verified badge. Cloud metadata не меняет payload, canonicality/validity/finality/cursor и не выдаёт payload permission. DELETE удаляет только mutable row, immutable source/history сохраняются. Evidence: DOM/XSS assertions, API errors и protocol DB invariants до/после. Покрывает REQ-CLOUD-010/011/012. |
| T-CLOUD-011 | Local owner и пользователь без cloud membership; отдельный CloudProvisioningService с scoped non-owner/NOBYPASSRLS credential; cloud outage и lost-response harness. | Создать local account через UI при недоступном cloud; выполнить owner provisioning, потерять response на remote commit и безопасно повторить с тем же key. Восстановить cloud; затем disable local account, задержав remote cleanup, и попытаться использовать прежнюю session. | Local account сохраняется и может пройти разрешённый local login независимо от failed/pending cloud provisioning. Успешный повтор создаёт одну membership/profile pair и receipt, не второй profile; UI показывает фактический provisioning status. Обычный CRUD pool и не-owner не выполняют provisioning/SET ROLE. Disable немедленно блокирует BFF/session несмотря на задержку remote DISABLED; авторство прежних records сохраняется. Evidence: отдельные local/remote commits, safe retries, отсутствие distributed rollback и privilege escalation. Покрывает REQ-CLOUD-014. |
| T-CLOUD-012 | Настоящая общая PostgreSQL с views/notes/memberships/revisions/receipts, актуальный backup и изолированное restore-окружение: отдельная БД/инстанс на A либо отдельный provider project; fixtures quota границ, включая разные actors одного workspace; параметры ресурсов/соединений и применимые provider limits зафиксированы. | Сделать backup/export без credentials, восстановить отдельно и проверить строки/индексы/RLS/identity isolation. Измерить фактические RPO/RTO; проверить reconnect при rotation server credentials. Конкурентно создавать/удалять на границах 100 views/user/workspace и 10000 notes/workspace; проверить configured rate/body/pool/polling limits, просканировать restored/export артефакты на secrets. | Restore сохраняет revision, membership, receipts и данные, не подменяет local identities; реальный DR target RPO≤24 h/RTO≤4 h подтверждён измерениями либо фиксируется FAIL/BLOCKED. Rotation не меняет event signer/domain. Общий lock protocol не даёт превысить quota, включая конкуренцию разных authors notes; лишний create даёт CLOUD_QUOTA_EXCEEDED, configured rate — 429, bounded limits соблюдены. Ни credentials, ни note body/profile/filter copies не появляются в receipts/audit; экспорт не раскрывает runtime secrets. Evidence: фактический restore report, quota concurrency assertions, измерения и secret scan, без обещаний непроверенного provider PITR. Покрывает REQ-CLOUD-013/015/017. |


## 12.8. Учебные проверки

T-COURSE-001–012 определены в [22_COURSEWORK_ALIGNMENT](docs/22_COURSEWORK_ALIGNMENT.md) и являются частью общего каталога. Они проверяют каждый критерий отчёта/реализации/защиты; запуск программного test suite не заменяет ручную проверку DOCX/PDF, screenshots, live demo и фактическую запись сдачи. Все статусы изначально NOT_RUN, evidence PLANNED.


---

<a id="chapter-15"></a>

# 13. Исследовательские эксперименты и воспроизводимость

*Модульный источник: [docs/13_BENCHMARKS.md](docs/13_BENCHMARKS.md).*


Версия: 1.1.0. Статус: **протокол будущего исследования; измеренных результатов в ТЗ нет**. Параметры BB-1 заданы в [SPEC_BASELINE.md](SPEC_BASELINE.md), функциональная корректность проверяется по [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md). Сравнение проводится после прохождения correctness gates: экономия ценой потерянных событий, слабой верификации или пропуска дорогих запросов не принимается.

## 13.1. Исследовательские вопросы

H1: уменьшает ли ограниченное ожидание и выбор blob/calldata фактически оплаченную сетевую стоимость при сопоставимом обслуживании входной нагрузки? H2: как EDF + weighted DRR и reservation меняют хвост задержки, starvation и доли producer относительно FIFO и score policy? H3: какие издержки создают подписи, ABI, проверка данных, архивация и надежная доставка? H4: в каких режимах предложенная политика проигрывает простым правилам?

Это проверяемые гипотезы, не обещания положительного результата. Разрешены выводы «выигрыш не обнаружен», «выигрыш только при данной нагрузке» и «простая политика лучше». Новизна оценивается по конкретному сочетанию механизмов BB-1 и экспериментальному результату; shared blobs, выбор транспорта и cost/delay optimization сами по себе не объявляются новыми.

| ID | Требование | Приоритет | Метод проверки |
| --- | --- | --- | --- |
| REQ-BENCH-001 | Выполнить восемь описанных preset на общих fixtures и условиях, кроме явно указанного алгоритмического различия. | P1 | Manifest и comparison matrix. |
| REQ-BENCH-002 | Ни одна online policy не получает будущих arrivals, fee points, failures или результатов включения. | P1 | Replay access audit и тест с измененным будущим. |
| REQ-BENCH-003 | Отдельно представить simulation, local EL+CL и testnet результаты; не смешивать их в одной колонке actual cost. | P1 | Source field каждой серии. |
| REQ-BENCH-004 | Учитывать offered/accepted/rejected/backlog/censored события и полностью оплаченные reverted/duplicate tx. | P1 | Сверка ledger и conservation counts. |
| REQ-BENCH-005 | Сохранить inputs, seeds, versions, configs, decisions, receipts и способ вычисления каждого графика. | P1 | Независимый повтор на чистом стенде. |
| REQ-BENCH-006 | До held-out теста заморозить настройки, workload families, основной набор метрик и критерии сравнения. | P1 | Hash протокола и chronology в отчете. |
| REQ-BENCH-007 | Выполнить ablations, sensitivity и неблагоприятные сценарии; публиковать отрицательные результаты. | P1 | Полнота итоговой таблицы. |
| REQ-BENCH-008 | Подтвердить hard NFR отдельным измерением, а исследовательский выигрыш оценивать с неопределенностью. | P1 | Раздельные acceptance и research reports. |

## 13.2. Сравниваемые политики

Общие условия: одинаковые signed events, payload, ABI, registry, one-blob cap, authorization, archive/retrieval policy, admission/budget limits, durable implementation и failure model. Транспорт меняет размещение, но не содержание события. Calldata baseline публикует все batchBytes, а не только digest. Порог размера применяется к actual ABI bytes. Общий FIFO tie-break: durable acceptedAt, producer address, lane key, sequence, eventId. Исключение — явно заданный score/deadline ordering с тем же финальным tie-break.

Все варианты используют один и тот же sender bottleneck: максимум один unresolved broadcast attempt на publisher EOA; следующий nonce доступен после INCLUDED. Admission urgent tokens общие: producer rate8192 marginal bytes/s, burst32768; global rate16384 bytes/s, burst126972, если scenario не задает другую одинаковую конфигурацию. B7 не получает дополнительный бюджет, ключи, квоты или более быстрый RPC относительно B5.

| ID / preset | Точное правило первой версии | Роль |
| --- | --- | --- |
| B0 `calldata_immediate_v1` | Каждое принятое событие отправляется отдельным calldata batch при доступном nonce; ограничение lane сохраняется. | Проверка учета fixed overhead; отдельно от основных экономических выводов. |
| B1 `calldata_batched_v1` | FIFO packing; отправка при невозможности добавить следующий eligible record из-за byte/count cap либо oldest age=60000 ms; только calldata. | Сильный batching comparator, исключающий искусственный выигрыш над одиночными tx. |
| B2 `blob_full_timeout_v1` | Те же FIFO packing и triggers, только одна blob; timeout=60000 ms. | Простая стратегия заполнения и ожидания. |
| B3 `bam_like_v1` | FIFO в группе lane; группа готова при fill≥0.75 либо oldest age≥60000 ms либо count≥8; группы упаковываются oldest-first, не вмещающаяся группа пропускается целиком. Только blob. | Адаптация заданной BAM policy к BB-1, без заявления протокольной совместимости. |
| B4 `auto_current_v1` | FIFO batch/trigger B1; в момент отправки выбрать минимальную текущую оценку среди feasible blob/calldata. Прогноз и дополнительный wait отключены. | Практический comparator выбора транспорта. |
| B5 `edf_drr_auto_v1` | Та же candidate selection, urgent reservation и admission, что B7; trigger при full/count cap, oldest age=60000 ms либо effective deadline−guard. Выбор транспорта по текущей цене; прогнозное ожидание отключено. | Выделяет вклад cost waiting при сильной fairness/deadline политике. |
| B6 `amfs_adapt_v1` | Score по bid/wait/size для eligible lane prefixes; trigger B2, текущий blob transport; проектные адаптации ниже. | Сравнение с опубликованным семейством shared-blob scoring. |
| B7 `blobbus_v1` | Полная политика [05_SCHEDULER.md](docs/05_SCHEDULER.md): EDF + DRR, reservation, fork-aware transport choice, bounded cost wait и guard. | Исследуемый вариант. |

Под «full» понимать невозможность добавить очередной выбранный eligible record, а не требование заполнить до недостижимого byte value. Если вариант допускает skip-to-fit, это фиксируется в manifest; нельзя незаметно дать такой packer только B7. B3 сохраняет собственное whole-group правило как исследуемое отличие. Инвариант lane prefix обязателен для всех вариантов; ни один comparator не получает преимущество путем публикации потомка без предшественника.

Группа B3 — максимальный непрерывный prefix одной lane, который сам помещается в один BB-1 batch; бесконечная очередь не становится одной заведомо невмещающейся группой. Fill группы считается по ее одиночному ABI batch, а финальная упаковка пересчитывает фактические общие bytes с одним header224. B1/B2/B4 также не останавливают очередь на whole-lane размере: выбирается допустимый record prefix. При нескольких ready groups B3 оставляет whole-group skip как собственное ограничение, отражая packing loss в метриках.

BAM-like опирается на pinned [default policy, commit 75f45d8e…](https://github.com/defi-wonderland/bam/blob/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-poster/src/policy/default.ts). При реализации сверить именно этот revision и сохранить mapping отличий: BB-1 lane вместо tag, собственный codec/size cap, общий admission. Название не означает запуск официального BAM или воспроизведение его протокола. Практика переключения blobs/calldata/auto описана в [официальной документации OP batcher](https://docs.optimism.io/chain-operators/guides/configuration/batcher); B4 — самостоятельный BB-1 comparator, а не эмуляция всей OP Stack.

Перед held-out прогоном выполнить общий training grid: timeout 15000/60000/300000 ms, fill 0.75/0.90/1.00 там, где параметр применим. Для каждой политики разрешен одинаковый бюджет 12 конфигураций, выбор по заранее заданному Pareto cost/latency/coverage критерию. В основном отчете одновременно показать default и выбранный на training вариант. Нельзя выбирать лучший timeout по будущему тестовому trace или давать B7 больший tuning budget.

### Адаптация AMFS

Источник модели: Saif, Migliorini, Spoto, [Adaptive Multi-Factor Scoring in Shared Blob…](https://www.researchgate.net/publication/389905456_Adaptive_Multi-Factor_Scoring_in_Shared_Blob_for_Improving_Data_Availability_in_Layer_2_Blockchains), DOI [10.1109/ICBC64466.2025.11114451](https://doi.org/10.1109/ICBC64466.2025.11114451). Используется weighted score нормированных bid, waiting rounds и size; веса обновляются exponential smoothing. Публикуемые авторами наблюдения median wait не трактуются как индивидуальные deadline guarantees.

Для нашего comparator фиксируются следующие **проектные адаптации**, которые не являются точным воспроизведением эксперимента статьи:

- Один contender — непрерывный prefix одной lane, построенный до32768 marginal ABI bytes либо до доступного конца; marginal bytes равны сумме `544+pad32(payloadLen)`. Слишком большой единичный record остается целым, общий batch cap сохраняется. Round=1000 ms simulated time; waiting rounds считаются от появления oldest record.
- `score = α·b + β·w + γ·s`; b и w — min-max normalization текущих contenders, при нулевом диапазоне значение0; `s=prefixMarginalBytes/(126972-224)`. Веса сначала1/3, затем нормируются к сумме1. При нулевой сумме оставить предыдущие веса.
- Current targets: mean bid/max bid, median wait/10 rounds, mean prefix marginal bytes/(126972−224). Нулевой знаменатель дает0. Smoothing factors `(0.5,0.9,0.7)`; расчет на входах текущего round, порядок и precision фиксируются. Score descending, затем общий tie-break; целый prefix, который не вмещается, пропускается.
- BB-1 не имеет оплаты участников. В основной серии `bid=1` для всех — это нейтральный синтетический признак, не ETH и не revenue. В sensitivity bids берутся из фиксированного fixture; они не входят в стоимость сети и не доступны только одному варианту как скрытые ресурсы.
- Не добавлять AMFS неописанный starvation backstop ради улучшения результата. Вариант с guard допустим как отдельная ablation `amfs_adapt_guard`, с явным новым именем. Сохраняются все scores/weights и mapping к prefix.

DRR comparator основан на идее учета обслуживания через deficit из [оригинального отчета Shreedhar/Varghese](https://repository.library.washu.edu/cse_research/339/); конкретные producer aggregation, quantum, reservation и компенсация attempts являются решениями BB-1.

## 13.3. Workloads и входные traces

Генератор принимает `scenarioId, generatorVersion, seed, chainDomain, producerCount, laneCount, arrivalModel, payloadModel, classMix, weights, failureTrace`. PRNG и seed derivation закрепить в коде и manifest; не использовать `Math.random()` или время запуска. События формируются заранее, подписи и payload bytes повторяемы. Для публичного testnet тестовые ключи и адреса иные, но workloads логически сопоставимы; эта смена domain фиксируется.

| Family | Заданные параметры основной серии | Назначение |
| --- | --- | --- |
| W1 sparse | 20 producer, по одной lane; Poisson aggregate λ=0.1/1/5 events/s; payload 256 bytes; classes 10/60/30%. | Недозаполненные blob и задержка ожидания. |
| W2 steady | 20 producer; λ=20/50/100; payload 256/1024/8192 bytes отдельными сериями; classes 10/60/30%. | Режимы до и возле capacity, влияние overhead. |
| W3 burst | Base 10/s; каждые 120 s burst 200/s на 10 s; 40 producer; смесь payload 256:1024:8192=60:30:10%. | Queue growth, drain и admission refusals. |
| W4 skew | 20 producer, λ=5/20 events/s, payload1024; один генерирует80% bytes, остальные делят20%; отдельный вариант100 lane у hot producer. | Защита от stream splitting и распределение обслуживания. |
| W5 priorities | 20 producer, λ=20/s, payload1024; urgent fraction0/10/50/90%, остаток standard; веса1 либо повторяющиеся1/2/4. | Reservation, weighted fairness и overload. |
| W6 adversarial | Gaps, conflicting valid events, duplicates 1/10%, signature faults 1%, max-sized payload; порядок задан fixture. | Стоимость отказов и надежность; отдельно от чистой экономической серии. |
| W7 availability | 60 s RPC outage, 30 s lost replies, 120 s archive outage, один controlled pre-final reorg. | UNKNOWN, recovery и censored delays. |
| W8 boundary | Queue 100000, producer cap5000; размеры у ABI padding/cap; quote stale; budget insufficient. | Предельные условия без обещания SLO. |

Основной размер payload фиксируется в bytes, не в «KB». Две серии содержимого: pseudorandom bytes и zero-heavy bytes с долей нулей 80%; BB-1 compression выключена. Это нужно для корректного сравнения calldata gas, а не для получения искусственной бесплатной blob. Arrival times одного seed одинаковы у всех policies; rejections не удаляют событие из offered cohort, producer retry моделируется общей backoff policy.

Если строка не задает иначе: одна lane на producer, равномерное распределение потока между producer, Poisson arrivals, class mix10/60/30%, weight1. W6/W7 используют базовую нагрузку W1 λ=1/s, payload256,20 producer, меняя только перечисленные faults. W7 начинается после warmup: RPC outage на240s, lost replies на480s, archive outage на720s, reorg на960s. W6 выбирает повреждаемые события детерминированно по seed. W8 не участвует в экономическом усреднении: это явно preloaded boundary fixture, без имитации обычного admission. Для dedicated saturated fairness дополнительно использовать общий frozen eligible snapshot normal-only с достаточной очередью у20 producer; этот microbenchmark не подменяет end-to-end admission experiment.

Training seeds `1001..1005`, held-out seeds `2001..2020`; диапазоны неизменны после freeze. Core simulation: W1–W5 × заранее выбранные low/medium/high fee traces × 20 seeds × presets. Необязательные Cartesian combinations не создаются автоматически: до запуска записать явный scenario matrix и обоснование исключений. W6–W8 выполняются как отдельные fault/limits серии. Smoke использует один seed, не участвует в выводах.

В основной run: warmup 120 s, steady arrivals 1800 s, затем arrivals прекращаются и drain до 600 s. Учитывать отдельно cohort warmup и основной cohort. Если queue осталась, ее не сбрасывать в отчете: duration до horizon right-censored. При сохраняющейся невозможности обслуживания остановка происходит по заранее заданному horizon, а не когда график стал выгодным.

Fee trace содержит chain/genesis, block number/hash/parentHash/timestamp, observedAt, active fork parameters, baseFeePerGas, blob-related header fields, priority-fee input и источник. Chain trace дополнительно содержит capacity, RPC latency/errors, receipts и finality observations там, где они реально известны. Пропуски и источник interpolation отмечаются. Raw trace immutable с SHA-256, URL/выгрузкой и временем получения; суммы в integer wei.

Online engine видит только данные с `observedAt≤decisionTime`; predictor обучается только на префиксе. Historical replay с exogenous fees не моделирует влияние собственных tx на будущую цену. Price-only trace не позволяет объявить measured inclusion/finality: их модель задается отдельно и подписывается как simulated. Offline oracle допустим лишь как отдельная теоретическая lower bound, никогда как конкурентная online policy.

## 13.4. Симуляция и проверка модели

События одного timestamp исполняются в фиксированном порядке: новые chain/failure observations → завершенные durable actions/receipts → arrivals/admission → deadline/scheduler decision → delivery. Порядок, tie-break и precision входят в simulator version. Длительность CPU и DB не подменяется нулем для утверждений о производительности: simulation исследует policy, NFR измеряются отдельно.

Local EL+CL серия: не менее пяти парных повторов W1/W2/W4 и по одному полному run W6/W7 на каждой поддерживаемой fork profile. Testnet серия подтверждает отправку, независимое получение и receipt arithmetic минимум для трех допустимых размеров batch обоих транспортов; она не заменяет статистику controlled comparison. На публичной сети fee snapshots между последовательными вариантами различаются; фиксировать это ограничение и не выдавать разницу за причинный эффект политики.

Перед экономическими выводами на одинаковых calldata/blob inputs сравнить модель gas с реальным execution по каждой fork profile. В случае несоответствия публиковать error distribution и исправить модель либо ограничить выводы. Network transaction gas cap, wrapper/proof requirements и доступные RPC capabilities проверяются заново; константы исторического fork не переносятся молча.

## 13.5. Метрики и учет

### Стоимость

Для завершенного canonical receipt:

```text
txCostWei = gasUsed * effectiveGasPrice
          + blobGasUsed * blobGasPrice
runCostWei = sum(txCostWei всех оплаченных tx данного run)
costPerUniqueFinalized = runCostWei / uniqueValidFinalizedEvents
costPerPayloadByte = runCostWei / uniqueValidFinalizedPayloadBytes
```

Для calldata blob-слагаемое равно нулю. Учитывать reverted tx, повторные publications, замену, если она реально оплачена, и служебные checkpoints; отдельно показывать subtotal data/checkpoint/revert/duplicate. Fee cap не является фактическим расходом. Orphaned receipt не считается finalized оплатой canonical chain. UNKNOWN имеет неразрешенную стоимость; такой run помечается incomplete и не используется для окончательного процента экономии до reconciliation. Reservations и debits показываются отдельно. При нулевом denominator результат undefined, не 0.

`saving=(costBaseline−costVariant)/costBaseline` допустим только для одинакового completed offered cohort и одинакового coverage; иначе выводить Pareto cost/coverage/latency без единственного «выигрыша». Временная стоимость accepted-but-pending не исчезает из знаменателей задержки. Не распределять стоимость только на успешно выбранные дешевые запросы, скрывая остальные. Storage/RPC/CPU costs публикуются отдельными физическими показателями; денежная конверсия требует указанного тарифа/даты и sensitivity, не произвольной суммы с network wei.

Снижение costs при большей доле deadline misses либо худшей tail latency показывать как trade-off. Заявление об улучшении при сопоставимом SLO требует заранее выбранного допуска по miss ratio/p95 и его проверки на held-out runs; допуск нельзя вводить после просмотра результата. Общая стоимость и соблюдение SLO показываются рядом с каждым процентом экономии.

### Задержка, пропуски и backlog

Для события записать outboxCommittedAt, firstSubmit, durableAccepted, firstRpcAccepted, included, finalized, verifiedAvailable, consumerApplied. Producer-created→dispatch измеряется от фактического outbox commit в инструментированном генераторе, а не от произвольного signed createdAtMs. В многохостовом run фиксировать clock offsets/неопределенность; отрицательную latency не обрезать молча. Показать created→dispatch и accepted→dispatch отдельно, затем inclusion/finality/application lag. Miss определяется относительно сохраненного deadline; dispatch означает RPC accepted, а не finality. RPC timeouts остаются UNKNOWN до reconciliation; поздно подтвержденный receipt не позволяет придумывать отсутствующий timestamp RPC ответа.

Основной accepted SLO denominator — все accepted события, deadline которых наступил к horizon. Неотправленные с истекшим deadline считаются miss. Еще не истекшие pending показываются отдельно. Для offered cohort публиковать acceptance ratio, refusals по причинам, retries, producer outbox wait, completed fraction, backlog count/bytes/oldest age. Latency quantiles только completed событий помечать conditional; дополнительно дать число right-censored и нижние границы их ожидания. Survival analysis допустим с явными предпосылками цензурирования; нельзя считать административный timeout успешной доставкой.

### Fairness и utilization

Fairness измерять по actual encoded record bytes на producer, нормируя на configured weight. Для interval Δ выделить множество producer, которые весь interval были backlogged, authorized, имели eligible prefix и не были индивидуально budget blocked; причины исключения и их число обязательны. У каждого `x_i=servedBytes_i/weight_i`; `J=(sum x_i)^2/(n*sum x_i^2)`. При n=0 либо total service=0 индекс undefined. Делать отдельно all-class и ordinary reserved-capacity серии. Общий budget outage не превращается в хорошую fairness: показывать zero-service intervals.

Основная delivered-service серия считает marginal bytes уникальных VALID событий по первому FINALIZED canonical publication; повторные occurrences не увеличивают delivered throughput и fairness. Отдельная scheduler-service серия считает DRR/EDF selected bytes с debit/compensation по ledger. Эти ряды не смешиваются: finality lag и unresolved attempts могут различать их во времени. Публиковать оба временных определения и backlog eligibility. Fixed ABI header не приписывать одному producer только из-за порядка records; fairness uses marginal bytes.

Записывать signed serviceClass и selection mode `EDF / DRR_RESERVED / DRR_REMAINDER` отдельно: approaching-deadline standard/bulk также может попасть в EDF. DRR-only fairness использует множество producer с normal eligible prefix; общий weighted fairness для EDF+DRR не гарантируется. Credit ledger списывает только DRR-selected marginal bytes, urgentServedBytes публикуется отдельной метрикой. Adaptive guard2..5s является отдельным preset/config и ablation; основная серия имеет fixed2000ms у B5 и B7.

Jain index — только один показатель. Обязательны min/max normalized service, per-producer p95/max wait, longest eligible no-service interval, доля intervals без обслуживания и starvation counter. При динамическом active set использовать короткие окна 60 s и дополнительно weighted ideal service integral по доступной емкости; нельзя сравнивать потребителя без спроса с постоянно ожидающим. Разбиение producer на lane не меняет denominator weights.

Для batch длины L и суммы payload P:

```text
ABI metadata/signature overhead = L - P
blob frame overhead = 4
blob logical padding = 126976 - 4 - L
field-element padding = 4096
physical blob bytes = 131072
ABI fill ratio = L / 126972
payload physical utilization = P / 131072
```

Отдельно измерить transaction wrapper, commitments/proofs, HTTP/API и archive storage overhead. Не называть `ABI fill ratio` полезной загрузкой payload. Per-event allocation общего metadata — аналитическая условность, метод фиксируется; aggregate transaction fee остается первичным измерением.

## 13.6. Статистический анализ, ablation и отчет

Сначала показывать абсолютные costs, achieved throughput, coverage и latency distribution, затем относительные изменения. Для каждой серии: n runs/n events, median, p90/p95/p99, min/max, ECDF и 95% confidence interval парной разницы. Единица повторения — независимый seed/run, а не отдельный коррелированный event. Использовать paired bootstrap по runs; для длинных trace при block bootstrap фиксировать block length и sensitivity. При менее 10000 completed samples p99 помечается как нестабильная оценка и сопровождается количеством tail observations; нельзя дорисовывать точность.

Не смешивать разные workload families в один средний «процент экономии». Основные выводы заранее относятся к H1–H4; при множественных формальных significance tests указать family/correction. Представлять practical effect и доверительный интервал, а не только p-value. При CI, пересекающем ноль, статистически убедительный выигрыш не установлен.

Обязательные ablations B7: без cost wait; всегда blob; всегда calldata; EDF без DRR; DRR без EDF; reservation=0/20/40%; fairness per-lane вместо per-producer как негативный контроль; EWMA alpha=0.1/0.2/0.5; guard=1000/2000/5000 ms; archive verification off только как диагностический overhead experiment, без сравнимых гарантий. Каждая ablation меняет один фактор, прочие inputs одинаковы. Поведение при постоянно растущей цене, long sparse tail и budget starvation публикуется обязательно.

Для B6 проверить sensitivity prefix cap8192/32768/65536/126748 marginal bytes, сохраняя целые records и общий ABI cap; default32768 не подбирать по held-out результату. Это отделяет свойства score от произвольного размера группировки и не позволяет получить преимущество B7 только за счет неудачного chunk size comparator.

Пакет воспроизведения будущей реализации включает README с одной командой повторения, immutable scenario matrix, версии/lockfiles/image digests, chain/fork manifest, seeds и generated event fixtures, fee/failure traces, policy configs, per-decision logs, batch hashes, receipts, archive verification reports, raw metrics, analysis scripts и report.md. Все файлы имеют checksums; secrets исключены, public test keys явно помечены. Автор результата не может вручную менять агрегированные numbers без воспроизводимого script diff.

Независимый проверяющий воспроизводит минимум одну W1, W4 и fault серию на чистом стенде. Детерминированная simulation должна дать одинаковые decisions, batches и integer cost; реальная сеть сравнивается по инвариантам и статистике, не по одинаковым block timestamps. Итоговый отчет перечисляет подтвержденные/неподтвержденные гипотезы, проигрышные режимы, ограничения модели и основания для следующей версии. Отсутствие преимущества не разрешает удалить сильный baseline.


---

<a id="chapter-16"></a>

# 14. Разработка, окружения, выпуск и эксплуатация

*Модульный источник: [docs/14_DEVOPS.md](docs/14_DEVOPS.md).*


**Версия:** 1.1.0. Этот документ определяет требуемые артефакты и команды будущего репозитория. Архив ТЗ не содержит исполняемую реализацию, Compose stack или готовые scripts. Примеры команд станут исполнимыми после реализации соответствующих задач backlog.

Independent reader restore для фиксированного finalized range обязателен уже в P0. Checkpoint signing/relay и проверка полноты до подписанной границы — P1. CI capability manifest разделяет эти проверки: отсутствующий P1 механизм в MVP не маркируется как успешно протестированный.

## 14.1. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-OPS-001 | Организовать strict TypeScript pnpm monorepo с независимыми publisher, reader, dashboard и demo apps | P0 | Чистый checkout и build |
| REQ-OPS-002 | На M0 закрепить точные версии runtime/toolchain/dependencies/images/setup и сохранить compatibility manifest | P0 | Lockfile/digest audit и повторная сборка |
| REQ-OPS-003 | Предоставить документированные scripts §14.3, единые exit codes и machine-readable вывод | P0 | CLI smoke и bad-argument tests |
| REQ-OPS-004 | Валидировать всю конфигурацию до допуска runtime к публикации или применению | P0 | Отсутствующие/ошибочные параметры, secret leak test |
| REQ-OPS-005 | Разделить local-demo, CI, local-full, testnet и prod-like profiles без неявного fallback | P0 | Запуск несовместимой комбинации flags |
| REQ-OPS-006 | Запуск Compose зависит от health/schema readiness, а не только container started | P0 | Медленный PostgreSQL, отсутствующий bucket, schema mismatch |
| REQ-OPS-007 | Liveness не зависит от RPC; readiness отражает возможность безопасной работы конкретной роли | P0 | Outage каждого dependency |
| REQ-OPS-008 | При shutdown сохранить jobs/leases и дать завершиться локальному commit; не объявлять signed tx отмененной | P0 | SIGTERM/SIGKILL в критических фазах |
| REQ-OPS-009 | Миграции выполнять отдельным owner и проверять upgrade с предыдущей поддерживаемой схемы | P0 | Migration integration suite |
| REQ-OPS-010 | CI проверяет types/lint/unit/contracts/integration/golden vectors и запрещает secrets в fork jobs | P0 | Required checks и workflow permissions |
| REQ-OPS-011 | Перед R1 выполнить real blob retrieval, crash/reorg/recovery и UI E2E на закрепленных environments | P1 | Полный evidence bundle |
| REQ-OPS-012 | Unknown fork/client capability блокирует соответствующую transport path до повторной квалификации | P0 | Unsupported-fork и unavailable-adapter fixtures |
| REQ-OPS-013 | Release manifest связывает source commit, images, schema, contract, config и test evidence | P0 | Проверка содержимого release bundle |
| REQ-OPS-014 | Экспортировать ограниченные по cardinality metrics и очищенные structured logs | P0 | Label budget test и secret redaction |
| REQ-OPS-015 | Настроить alerts на finality conflict, unresolved nonce, GAP, archive и backup failures | P1 | Инъекции отказов и проверка срабатывания |
| REQ-OPS-016 | Не удалять events/signatures/occurrences/policy history автоматически в R1 | P0 | Retention job dry-run и protected-range test |
| REQ-OPS-017 | Хранить raw blobs минимум 90 суток и сохранять recovery/experiment ranges до явного export/operator action | P0 | Проверка archive inventory и deletion plan |
| REQ-OPS-018 | Создавать согласованные recovery bundles PostgreSQL/SQLite/config/archive inventory и независимую копию | P1 | Restore в чистое окружение |
| REQ-OPS-019 | Отдельно измерить crash RTO/RPO и backup DR RTO/RPO по принятой модели | P1 | Протокол двух разных учений |
| REQ-OPS-020 | Привязать operations к actor/reason/scope/revision, dry-run и durable operationId | P0 | Повтор, race и timeout CLI/API |
| REQ-OPS-021 | Операционные scripts не меняют исходные protocol bytes, не обходят validation и не выполняют SKIP consumer cursor | P0 | Ревизия команд и negative tests |
| REQ-OPS-022 | Ограничить CPU/RAM, workers, connections, retries и backlog; измерять saturation | P0 | Нагрузочная приемка reference host |
| REQ-OPS-023 | Продвижение release и rollback выполняются по §14.7 с reconcile before resume | P1 | Репетиция обновления и возврата |
| REQ-OPS-024 | Версии benchmark artifacts и raw evidence закреплять checksum; incomplete run сохранять как incomplete | P1 | Export verification и оборванный run |
| REQ-OPS-025 | На M0 документировать точный способ full blob retrieval для выбранного active fork и проверять его повторно при обновлении | P0 | Full roundtrip на реальном EL+CL/testnet |

## 14.2. Репозиторий и воспроизводимость

Проект должен содержать `apps/publisher`, `apps/reader`, `apps/dashboard`, `apps/demo-producer`, `apps/demo-consumer`, `apps/benchmark-runner`; общие `packages/protocol`, `packages/codec`, `packages/crypto`, `packages/sdk`, `packages/scheduler`, `packages/archive`, `packages/observability`, DB migrations; Solidity workspace `contracts`; `infra`; fixtures и docs. Точная декомпозиция пакетов может уточняться ADR, но dependency direction не позволяет reader импортировать publisher persistence или UI импортировать signer.

Node LTS, pnpm, TypeScript, Solidity compiler, Foundry, viem, c-kzg и binding, PostgreSQL, SQLite library, Next.js/React, MinIO и Docker images закрепляются на M0. В release нет `latest`, плавающих git branches и непроверенных installation scripts. `packageManager`, runtime version file, lockfile и image digests входят в commit. Native c-kzg собирается/проверяется для поддерживаемой CPU architecture; установка на другой architecture не считается автоматически квалифицированной.

Сохраняются protocol golden vectors и exact bytes файлов schemas. `schemaId = keccak256(exact schema file bytes)`; formatter не переписывает утвержденный schema artifact без новой версии. `protocolVersion`, `codecVersion`, API version, DB migration number, policyVersion и release semver — разные версии; увеличение одной не означает молчаливую смену остальных.

## 14.3. Контракт команд разработки

Все перечисленные scripts подлежат реализации. Команды не должны требовать ручного редактирования внутренней БД. Основной путь нового разработчика:

```bash
pnpm install --frozen-lockfile
pnpm doctor -- --profile local-demo
pnpm config:validate -- --profile local-demo
pnpm infra:up -- --profile local-demo
pnpm db:migrate -- --profile local-demo
pnpm dev -- --profile local-demo
pnpm demo:run -- --scenario happy-path
```

| Script | Обязательное назначение |
|---|---|
| `pnpm doctor` | Проверить runtime/toolchain, native binding, setup checksum, свободное место, порты, профили; не печатать secrets |
| `pnpm config:validate` | Schema validation, cross-field limits, manifest/code/chain compatibility; sanitized effective config + hash |
| `pnpm infra:up` / `infra:down` | Управлять выбранным Compose profile; `down` сохраняет volumes, удаление — отдельная явная команда |
| `pnpm db:migrate` | Migration owner, lock, preflight, version check и audit результата |
| `pnpm lint` / `typecheck` / `build` | Детерминированные static gates и сборка всех apps/packages |
| `pnpm test:unit` / `test:contracts` | Unit/property и Foundry suites, включая boundary values |
| `pnpm test:integration` / `test:e2e` / `test:fault` | Интеграции, browser flows и fault injection по test strategy |
| `pnpm protocol:vectors` | Сверка encoder/decoder/hash/signature/KZG vectors между реализациями |
| `pnpm bench -- <subcommand>` | Dry-run/run/report/verify для immutable benchmark manifest |
| `pnpm ops -- <subcommand>` | Диагностика и контролируемые recovery операции из runbooks |
| `pnpm release:verify` | Проверить pins, digests, migrations, capabilities, evidence и отсутствие незаполненных mandatory полей |

CLI принимает `--profile`, `--config`, `--json`; выбор environment не выводится из имени shell user. Exit codes: 0 — команда успешно завершилась; 2 — неверные аргументы/config; 3 — отсутствует authorization; 4 — dependency unavailable; 5 — failed precondition/revision; 6 — verification failed; 7 — действие поставлено в очередь, результат еще не установлен, если caller явно запросил nonblocking mode. Для automation предпочтителен JSON с `state`, `operationId`, `retryable`, `requestId`; одно exit=0 у `--wait` означает конечный успех операции, а не только HTTP 202.

Mutating `ops` команды сначала имеют `--dry-run`; применение — `--apply --reason ... --expected-revision ...`. Command digest и scope возвращаются preview; реальное применение отклоняется, если prerequisites изменились. Secrets передаются файлом/stdin, не command-line аргументом. Прямые SQL исправления state через CLI не допускаются.

## 14.4. Конфигурация и секреты

Source of truth — versioned configuration с JSON schema и sanitized hash. Environment variables выбирают путь/config profile и secret files; они не являются неучтенным способом переопределить protocol limits. Effective configuration сохраняется без секретов при старте и включается в research manifest.

| Параметр / группа | Обязательность | Правило |
|---|---|---|
| `BB_ENV`, `BB_CONFIG_FILE` | Все apps | Явный profile и читаемый config; unknown fields запрещены |
| chainId, registry, deploymentBlock, codeHash | Chain apps | Один выбранный context, exact normalized values |
| producerManifestPath/hash, schema manifest | Producer/publisher/reader | Immutable revision, разрешенные epochs и exact schema bytes |
| fork/client capability manifest | Publisher/reader/bench | Версии, activation context, tested adapters и evidence |
| `BB_PUBLISHER_DB_URL_FILE` | Publisher | Только publisher runtime role |
| `BB_READER_DB_URL_FILE` | Reader | Только reader runtime role; publisher URL отсутствует |
| `BB_CONTROL_DB_URL_FILE` | Control/BFF | Scoped control role; migration owner отдельно |
| `BB_PRODUCER_KEY_FILE` | Producer signer | Private key только в нужном процессе, ожидаемый address проверяется |
| `BB_PUBLISHER_KEY_FILE` | Publisher signer | Отдельный EOA; funds/caps и nonce ledger проверяются |
| `BB_FALLBACK_KEY_FILE`, fallback expected address | Producer CLI при разрешенном direct fallback | Отдельно от producer Event key и publisher EOA; отсутствие/несовпадение блокирует fallback, но не подменяет ключ |
| RPC endpoint secret files | Chain apps | Credentials скрыты; configured host allowlist, timeouts, trusted canonicality source |
| archive endpoint/bucket/prefix | Publisher/reader | Один namespace; writer/read/backup credentials раздельны |
| archive access/secret key files | Archive adapter | Не включать в effective config hash как открытые значения |
| KZG setup path/checksum | Blob apps | Public pinned artifact, readonly mount |
| UI public origin, TLS/trusted proxy list | Dashboard/API | Exact origin; доверенные proxy заданы явно |
| local auth exception flag | Только local-demo | Default=false; loopback only; prod-like startup error |
| scheduler, quotas, retry, retention | Server config | Defaults baseline; изменения через versioned policy в разрешенных границах |
| SQLite paths | Demo producer/consumer | Отдельные локальные volumes, WAL durability settings |

В конфигурации нет реальных секретов; examples содержат placeholders. Secret files имеют ограниченные filesystem permissions и read-only mounts. `.env` с секретом не включается в git, support bundle или benchmark export. Ошибка конфигурации перечисляет имя проблемного параметра, но не его secret value.

Fallback runtime хранит отдельный nonce ledger в producer SQLite: account/context, next reservation, attempt family, exact signed bytes/hash, immutable transport payload, fee generations, receipt/finality, upper reservation и reconciliation state. Запись durable до RPC send; потеря publisher API не является основанием сбросить fallback nonce. По account допускается один unresolved broadcast; следующий nonce возможен после canonical mined receipt любого status и при доступном budget. Предыдущие upper reservations сохраняются до finalized receipt. Fallback ledger входит в backup producer и startup reconciliation; transient CLI без persistent state не допускается для реальной отправки.

### Профили

| Профиль | Допустимые chain adapters | Хранилище / цель | Ограничения |
|---|---|---|---|
| local-demo | Явно fixture либо квалифицированный local chain | PostgreSQL, SQLite, MinIO; показ workflow | Fixture banner, результаты не research evidence сети |
| ci | Deterministic fixtures и test containers | Эфемерные volumes | Нет production/testnet secrets; real chain checks отдельным job |
| local-full | Закрепленная совместимая EL+CL связка | Полный blob roundtrip и reorg/crash tests | Один execution dev node сам по себе не доказывает blob retrieval |
| testnet | Explicit selected network и tested retriever | Проверка integration и actual receipts | Funds cap, rate limits, network variability в отчете |
| prod-like | Тот же release с auth/TLS/backup/secrets | Репетиция эксплуатации R1 | Не означает обещание промышленного SLA |
| course-demo | Квалифицированный devnet/testnet с явной маркировкой | PG/SQLite + общая PostgreSQL, HTTPS UI на двух устройствах; server+DB на A и клиент B допустимы, hosted provider опционален | Все обязательные R1 функции; доказательства и exact release; recording не заменяет live demo |

## 14.5. Docker, запуск и остановка

Compose содержит PostgreSQL, MinIO, одноразовый migration job, приложения и опциональные EL+CL/metrics profiles. БД и object storage используют named persistent volumes. Containers запускаются без root, с readonly root filesystem где возможно, ограниченными writable mounts и CPU/RAM/pid limits. Наружу по умолчанию выставлен только dashboard/API loopback port; debug, DB, MinIO admin и metrics не открываются публично.

Порядок: хранилища достигают health → migration owner применяет совместимую схему → init job проверяет bucket/permissions → chain capabilities/config проходят проверку → reader и publisher стартуют с worker gates → dashboard/producer/consumer получают readiness. `depends_on` без health не гарантирует готовность зависимого сервиса; Compose требует явной проверки ready condition. [Источник: Docker startup order](https://docs.docker.com/compose/how-tos/startup-order/).

Liveness `/health/live` отвечает 200 при работающем event loop и не вызывает RPC/БД. Readiness `/health/ready` возвращает 200 только если сервис может безопасно выполнять свою основную роль, иначе 503 с bounded reason codes; детали доступны authenticated status endpoint. Для publisher обязательны совместимая БД/config/signer и reconciled nonce state; для reader — БД, проверенный context и доступный проверенный путь чтения; для consumer — локальная БД и разрешенная subscription/config. Archive outage переводит соответствующую операцию в degraded/unready без фиктивного AVAILABLE.

Read-only diagnostic APIs могут оставаться доступны при readiness=false; admission, dispatch и consumer commit имеют отдельные gates. Paused dispatch — явное operational state, а не причина бесконечно перезапускать контейнер. БД недоступна — нельзя вернуть durable accepted=202. Отказ RPC не вызывает liveness restart storm.

SIGTERM: прекратить новые admissions/jobs; завершить локальную транзакцию; сохранить состояние attempt; прекратить lease renewal; закрыть соединения. Grace period первоначально 30 секунд и проверяется fault suite. После SIGKILL рестарт восстанавливает committed state, reconcile выполняется до новых nonce assignments. Signed payload не удаляется при истечении lease.

Reference host: 4 vCPU, 8 GiB RAM, SSD. Connection pools и worker queues bounded; стартовая суммарная граница PostgreSQL connections приложений — 40, максимум publisher/reader по 10, control 5, остальное reserve/tools. Конкретные memory limits фиксируются после M0 profiling; release без записанного суммарного memory budget запрещен. Нельзя лечить перегрузку отключением fsync или загрузкой всех payload очереди в RAM.

## 14.6. Fork и capability matrix

Для каждого разрешенного deployment заполнить нижеописанную матрицу фактическими проверенными значениями. В ТЗ намеренно нет вымышленных номеров «последних» clients. Незаполненные поля допустимы до M0, но блокируют publication и R1 acceptance.

| Проверяемая capability | Что закрепить | Тест допуска |
|---|---|---|
| Execution context | chainId, genesis, active/scheduled fork, EL version/digest | Chain identity и known transaction receipt |
| Blob submission | type/encoding, gas/fee params, supported RPC route | Реальная signed blob transaction, receipt/log |
| Full blob retrieval | CL/retriever version, endpoint/adapter, source limitations | Получить полный blob, KZG, versioned hash, bytes roundtrip |
| PeerDAS path, если действует | Какие cells/columns доступны и как реконструируются/проверяются | Недостаточные cells → UNAVAILABLE; достаточные → полный проверенный blob |
| Calldata costs/caps | Active gas accounting, tx/block limits, estimateGas behavior | Feasible и infeasible batches, actual receipt accounting |
| Finality | Источник finalized block, lag semantics, trusted boundary | Finality и nonfinal reorg fixture |
| History | Earliest scan block, log range limits, archive retention | Retrieval старейшего заявленного recovery sample |
| KZG | Setup checksum, c-kzg/binding versions, CPU architecture | Positive/negative vectors |

После PeerDAS нельзя предполагать, что любой beacon endpoint хранит полный blob: действующий Fulu P2P specification вводит data columns и соответствующие процедуры. Способ сборки полного blob должен быть доказан тестом выбранного adapter, а не названием клиента. [Источник: Consensus Specs Fulu P2P](https://ethereum.github.io/consensus-specs/specs/fulu/p2p-interface/).

Неизвестный fork не заменяется последними известными fee constants. Отключение blob path допускает calldata только если config явно разрешает это и текущая estimate/cap проверка успешна. Нельзя сообщать successful blob benchmark при фактическом calldata fallback. R1 reader поддерживает direct transaction to registry; internal-call occurrence фиксируется как `UNSUPPORTED_INTERNAL_CALL`, trace RPC integration не предполагается.

## 14.7. CI, миграции и выпуск

Pull request gates: format/lint/typecheck, unit/property, protocol vectors, Foundry, API/schema contract tests, migrations на пустой и предыдущей поддерживаемой БД, integration с PostgreSQL/MinIO/SQLite, secret/dependency scans. Browser E2E проверяет критические состояния, fault suite — crash windows и unknown send. Дорогой full EL+CL roundtrip выполняется на контролируемом CI runner и перед release; ordinary PR fixtures не подменяют этот gate.

GitHub Actions закрепляются full commit SHA, job permissions минимальны. Fork PR выполняется без secrets и publishing rights. Нельзя запускать untrusted checkout с production credentials через привилегированный event. Release job принимает только commit, прошедший gates, и формирует checksum manifest. [Источник: GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use).

Миграции append-only и имеют checksum. Runtime role не выполняет DDL. Проверить schema version до старта workers; несовместимый binary завершает startup с понятной ошибкой. Upgrade rehearsal включает queued events, UNKNOWN attempts, active leases, partially available batches, policy history и consumer cursors. Не изменять eventId, подписанные bytes или смысл cursor миграцией. Индексы и backfills ограничивают блокировки и имеют progress/restartability.

Выпуск: остановить новые benchmark runs → dry-run backup/update plan → pause intake/dispatch и consumer effects → snapshot → migrate → развернуть pinned images → config/capabilities/vector smoke → read-only reconcile → проверить backlog/cursors → resume в установленном порядке. Окно и итог отражаются в audit. До pause уже подписанные transactions могут включиться; snapshot сохраняет их raw bytes/nonce.

Rollback к предыдущему binary допустим лишь при доказанной обратной совместимости schema. Иначе используется forward fix либо restore rehearsal в изолированной среде; production DB не откатывается поверх уже выполненных внешних эффектов. После любого restore сначала reconcile chain transactions и consumer durable state, затем разрешить новые записи.

Release bundle содержит commit, tag, package lock checksum, images/digests, protocol/codec/API/schema versions, ABI+deployed bytecode+deployment receipt, configuration/manifest hashes, KZG setup checksum, capability matrix, migration log, SBOM/dependency report, tests и benchmark evidence с условиями. Нельзя включать реальные private keys или database credentials.

## 14.8. Наблюдаемость

Metrics имеют prefix `blobbus_`, базовые units seconds/bytes, counters `_total`, buckets с документированными границами. Labels ограничены конечными enum: service, transport, service_class, state, reason_code, outcome и зарегистрированный environment. EventId, txHash, address, streamId, произвольный appId, URL, exception text и requestId запрещены в labels; они остаются в scoped logs/traces. Prometheus предупреждает о высокой cardinality labels и рекомендует единую величину/единицу в metric. [Источник: Prometheus naming](https://prometheus.io/docs/practices/naming/).

| Метрика | Тип / содержание |
|---|---|
| `blobbus_admission_total` | Counter accepted/duplicate/rejected по bounded reason |
| `blobbus_admission_duration_seconds` | Histogram до durable response; dependency exclusions отмечены отдельно |
| `blobbus_queue_events`, `blobbus_queue_bytes` | Gauge backlog; без per-event labels |
| `blobbus_oldest_accepted_age_seconds` | Gauge по service class |
| `blobbus_scheduler_tick_seconds` | Histogram; scanned/candidate count отдельно |
| `blobbus_attempts_total`, `blobbus_unknown_attempts` | Counter transitions и gauge unresolved |
| `blobbus_dispatch_delay_seconds` | Histogram от acceptedAt; producer create delay отдельно |
| `blobbus_deadline_miss_total` | Counter с documented eligible denominator |
| `blobbus_chain_scan_lag_blocks`, `blobbus_finality_lag_seconds` | Gauge относительно закрепленного источника |
| `blobbus_archive_fetch_total`, `blobbus_archive_fetch_seconds` | Outcome/corrupt/unavailable и duration |
| `blobbus_blocked_lanes`, `blobbus_delivery_retry_total`, `blobbus_dlq_events` | Consumer recovery indicators |
| `blobbus_rpc_errors_total`, `blobbus_fee_quote_age_heads` | Bounded RPC method/reason и свежесть |
| `blobbus_backup_age_seconds`, `blobbus_restore_verify_total` | Возраст последнего verified bundle и результаты учений |
| `blobbus_process_saturation_ratio` | CPU/worker/db-pool saturation с конечным resource enum |

Точный финансовый учет — integer wei в БД/exports; floating-point monitoring не является бухгалтерским источником. Trace spans связывают admission, scheduling, attempt, retrieval и delivery по identifiers; sampling не удаляет обязательный audit. Readiness, finality alarm и conflict evidence всегда регистрируются независимо от sampling.

Alerts: finality contradiction — немедленный critical/HALT; новый CONFLICT — critical lane stop; UNKNOWN дольше 120 секунд — investigation; fee quote старше двух observed heads — stale; scan не продвигается три наблюдаемых heads — warning; CORRUPT — immediate warning; последний verified backup старше 24 часов — critical DR target violation. Пороги являются начальными настройками проекта, а не network guarantees; quiet network не интерпретируется как три пропущенных блока без наблюдений.

## 14.9. Retention и backup

Events, signatures, occurrences, checkpoints и policy/audit history не очищаются автоматически в R1. Raw blobs минимум 90 суток. Диапазоны, необходимые для полного восстановления или исследования, имеют explicit hold до подтвержденного export и отдельной команды оператора. S3 lifecycle по одной дате не должен удалить последнюю копию protected range. Перед удалением требуется dry-run inventory: объект, причина, surviving copy, protected references и integrity result.

Backup включает publisher/reader/control PostgreSQL schemas, SQLite producer и consumer, configuration/manifests/schemas, deployment metadata, archive inventory/checksums и независимую копию соответствующих raw bytes. Секреты восстанавливаются отдельным защищенным способом, не включаются открыто в bundle. Initial schedule — каждые 12 часов; цель DR RPO≤24h проверяется возрастом последнего восстановленного bundle, не фактом запуска cron.

Для R1 допустим согласованный logical backup с коротким operational barrier: остановить новые локальные изменения, дождаться commit, записать high-water marks и снять PostgreSQL/SQLite snapshots. In-flight signed transactions остаются в manifest для reconciliation. Архивные objects копируются с проверкой hashes; bundle объявляется complete только после проверки всего защищенного диапазона. Поврежденный либо неполный bundle не обновляет `lastVerifiedBackup`.

SQLite backup должен применять Online Backup API либо другой документированно согласованный способ; простое копирование активного `.db` без WAL небезопасно как универсальная процедура. WAL требует локальной файловой системы общей для участвующих процессов; demo volumes не размещаются на произвольном network filesystem. [Источники: SQLite Backup API](https://sqlite.org/backup.html), [SQLite WAL](https://sqlite.org/wal.html).

Если оператор внедряет PostgreSQL PITR, нужны согласованная base backup и непрерывная последовательность WAL; `pg_dump` сам по себе не становится base backup для WAL replay. Этот вариант оформляется отдельным run profile и restore test. [Источник: PostgreSQL continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html).

Начальная retention backups: 14 ежедневных и 4 еженедельных verified bundles с отдельным export для release evidence; никакой такой rotation не удаляет единственную raw archive копию. Backup расположен в другом failure domain, чем рабочий volume. R1 требует полного восстановления в чистое окружение, проверки manifests, события до checkpoint, отсутствия двойного business effect и измерения DR RTO≤4h. Crash restart≤60s/RPO=0 для committed local DB — отдельный тест при исправном диске/БД, не замена DR учению. [Результаты перезапуска четырёх процессов и порядок воспроизведения](infra/evidence/service-restart.md).

## 14.10. Cloud и учебная поставка

Новые параметры и роли: [24.7](docs/24_LOCAL_CRUD_AND_CLOUD.md), отдельные migration ledgers, backups и runbooks RB-13/RB-14. К существующему scripts contract добавить `pnpm db:migrate:cloud`, `pnpm cloud:provision`, `pnpm test:app`, `pnpm test:cloud`, `pnpm course:check`, `pnpm docs:build`, `pnpm docs:check`. Это задания на будущие scripts, не команды уже поставленного monorepo. Dry-run provisioning не меняет данные; реальные credentials вводятся через secrets. Course readiness проверяет UI/local CRUD/cloud/UML/evidence, но не маркирует защиту состоявшейся.

Cloud SQL qualification подтверждает runtime grants/RLS, TLS certificate verification, pool cleanup, connection cap и отдельный restore. Снимок provider version/region/plan без secrets включается в deployment manifest; фактические ограничения тарифа проверяются при setup. Никакой плавающий provider SLA не копируется как обещание проекта.

Структура будущих учебных артефактов: `coursework/report/source`, `coursework/report/report.docx`, `coursework/report/report.pdf`, `coursework/diagrams`, `coursework/screenshots`, `coursework/presentation`, `coursework/demo`, `coursework/evidence`. Manifest связывает их с code commit, configuration, run IDs и hashes. Экспорт в DOCX/PDF проверяется после rendering: autoTOC, страницы, поля, подписи, читаемость diagram/screenshots, отсутствие обрезаний. `AGENTS.md` сохраняется в корне репозитория; копия в самостоятельной поставке совпадает побайтово с архивной.


---

<a id="chapter-17"></a>

# 15. Runbooks: диагностика и восстановление

*Модульный источник: [docs/15_RUNBOOKS.md](docs/15_RUNBOOKS.md).*


**Версия:** 1.1.0. Эти процедуры задают обязательные CLI и эксплуатационные проверки. В текущей основной ветке реализован `pnpm ops -- ...`; точные параметры, права, operation receipts и exit codes приведены в [руководстве CLI](docs/operations/OPERATOR_CLI.md), [Reader recovery](docs/operations/READER_RECOVERY.md), [nonce replacement](docs/operations/NONCE_REPLACEMENT.md) и [полном backup](docs/operations/FULL_BACKUP.md). Значения в `<...>` — placeholders, не готовые credentials или реальные идентификаторы. Наличие команды не подменяет сетевое, эксплуатационное либо независимое release evidence.

P0 процедуры применяются к фиксированному finalized block range и не зависят от signed Checkpoint. Все проверки «до checkpoint» и команды `checkpoints verify` в этом документе относятся к P1 и обязательны для полного R1; в MVP они заменяются отчетом проверенного диапазона без заявления producer completeness. Самостоятельная перестройка reader index остается P0.

## 15.1. Общие правила исполнения

Операция начинается с выбора deployment/profile, app scope, actor, reason и incidentId. Диагностические команды read-only. Изменяющая команда требует `--dry-run`, проверки возвращенного plan и `--apply --expected-revision ...`; новая revision требует нового preview. API возвращает durable operationId и предоставляет status lookup. Потеря HTTP ответа означает неизвестный результат команды, а не разрешение выполнить новую операцию с другим ключом.

В начале сохранить sanitized diagnostics: release/config/manifest hashes, chainId/registry, trusted source, finalized/scanned block hashes, attempts/nonce reservations, queue и consumer cursors. Секреты, raw signed transactions и payload не попадают в обычный support bundle. Доступ к защищенному forensic evidence ограничивается owner. Нельзя исправлять state прямым SQL, отключать signature verification, менять eventId или продвигать cursor через необработанное событие.

Safe stop состоит из отдельных gates: intake, dispatch, consumer effects. Paused dispatch запрещает новую подпись/отправку; read-only reconciliation и сохранение доступных данных продолжаются. Уже signed/sent transaction может включиться после остановки. CANCELLED разрешен только для PREPARED до durable SIGNED. Перевод signed tx в отмененную, nonce reset и self-transfer cancellation не входят в R1.

```bash
pnpm ops -- status --profile '<profile>' --json
pnpm ops -- diagnostics export --incident '<incidentId>' --redacted
pnpm ops -- runtime pause --target dispatch --dry-run --reason '<reason>'
pnpm ops -- operation get --id '<operationId>' --json
```

## 15.2. Обязательные процедуры

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-OPS-031 | Реализовать RB-01 для неизвестного результата отправки без повторного использования nonce | P0 | Timeout после принятия RPC и crash после send |
| REQ-OPS-032 | Реализовать RB-02 для блокирующего account nonce с immutable replacement | P0 | Недостаточная fee, queued higher nonces |
| REQ-OPS-033 | Реализовать RB-03 для stale RPC/fee без optimistic wait на устаревших данных | P0 | Остановка heads и рассинхронизация RPC |
| REQ-OPS-034 | Реализовать RB-04 для nonfinal reorg и отдельного finality HALT | P0 | Reorg fixtures и conflicting finalized hash |
| REQ-OPS-035 | Реализовать RB-05 для CORRUPT/UNAVAILABLE archive с независимой перепроверкой | P0 | Повреждение, удаление primary copy |
| REQ-OPS-036 | Реализовать RB-06 для GAP без пропуска позиции; checkpoint-bound verification добавить в P1 | P0 | Поздний predecessor и невосстановимый разрыв |
| REQ-OPS-037 | Реализовать RB-07 для equivocation с сохранением обеих версий и остановкой lane | P0 | Два валидно подписанных event одной позиции |
| REQ-OPS-038 | Реализовать RB-08 для DB outage без ложного durable acceptance | P0 | Disconnect/disk-full/commit uncertainty |
| REQ-OPS-039 | Выполнить RB-09 restore drill и измерить отдельные backup RPO/RTO | P1 | Чистая машина/volumes и verified backup |
| REQ-OPS-040 | Выполнить RB-10 по компрометации ключа с безопасной остановкой и сохранением history | P1 | Producer и publisher key compromise exercises |
| REQ-OPS-041 | Реализовать RB-11 независимого rebuild reader index без publisher DB; checkpoint-bound проверка — P1 | P0 | Удаление reader index в тестовом deployment |
| REQ-OPS-042 | Реализовать RB-12 для DLQ replay без skip и повторного бизнес-эффекта | P0 | Crash после consumer commit до ACK |

## RB-01. Неизвестный результат отправки транзакции

**Триггер:** attempt=UNKNOWN, timeout/reset после `eth_sendRawTransaction`, crash в SUBMITTING либо отсутствующий local response. **Цель:** установить фактическую судьбу уже сохраненной транзакции. Сам timeout не является доказательством отсутствия публикации.

### Диагностика

1. Остановить новые dispatch для соответствующего account; не останавливать reader/reconciliation. Найти persisted attempt, sender, nonce, txHash, signing intent, hash exact batch/blob bytes, budget reservation и возможные replacement hashes.
2. Проверить, что raw signed transaction была durable сохранена до send. Если запись отсутствует при evidence фактической отправки, объявить нарушением инварианта и HALT account; не восстанавливать payload по догадке.
3. Запросить receipt и transaction по всем сохраненным hashes через выбранный trusted RPC. Сверить network, block hash, canonical block, receipt status, registry/log и exact payload binding. `null` от одного provider не означает dropped.
4. Сравнить account nonce `latest`/`pending` как диагностические сигналы. Если canonical account nonce уже выше, а receipt неизвестен, выполнить ограниченный scan соответствующего диапазона блоков для фактически включенной транзакции sender+nonce. Значение pending nonce не доказывает включение.

```bash
pnpm ops -- attempts inspect --id '<attemptId>' --json
pnpm ops -- attempts reconcile --id '<attemptId>' --dry-run --reason '<incidentId>'
pnpm ops -- attempts reconcile --id '<attemptId>' --apply --expected-revision '<revision>' --reason '<incidentId>'
```

### Восстановление

5. Найден canonical successful receipt — сохранить INCLUDED, затем ждать verified finality; event не создается повторно. Receipt status=0 — REVERTED с отдельным признаком финальности receipt. До FINALIZED стоимость является provisional, upper money reservation сохраняется для любого status; у nonfinal REVERTED также сохраняются event reservation и service credits. Только после finalized status0 фиксируется окончательный paid gas expense, освобождается денежный остаток и возвращаются event reservations/service credits для нового планирования. После finalized status1 фиксируется окончательный debit и освобождается неиспользованный денежный остаток.
6. Найден известный replacement — связать историю, не учитывать один scheduler debit дважды. Найдена чужая транзакция с тем же sender/nonce — HALT account и расследование signer ownership; нельзя объявить наши события опубликованными.
7. Если результат остается неизвестным, сохранить UNKNOWN. При здоровом provider разрешен bounded rebroadcast **точно тех же signed bytes**, если key/account не выведен из эксплуатации. Новый nonce или новая транспортная ветвь не используются как способ скрыть неопределенность. Fee replacement допускается только через RB-02.

### Проверка

8. Проверить непрерывность nonce ledger, один логический attempt lineage, отсутствие двойного budget debit и корректность всех occurrences. Consumer должен применить event максимум один раз на subscription в пределах локальной transaction модели.
9. Resume account только после устранения блокирующей неопределенности. R1 допускает максимум один unresolved broadcast attempt на publisher EOA и останавливает новые assignments за неразрешенным nonce; после canonical mined receipt любого status разрешен следующий nonce без ожидания FINALIZED, если доступного бюджета хватает с учетом сохраненных upper reservations. Это не разрешает повторно планировать события nonfinal REVERTED. Зафиксировать фактические timings, RPC evidence и остаточные UNKNOWN; unresolved case не закрывать как success.

## RB-02. Блокирующий account nonce / недостаточная fee

Реализованные команды, DTO, права и результаты: [операторская инструкция RB-02](docs/operations/NONCE_REPLACEMENT.md).

**Триггер:** текущий unresolved nonce долго pending, fee ниже рынка либо недостаточно средств на зарезервированное обязательство. Несколько одновременно unresolved nonces возможны как последствие reorg ранее INCLUDED транзакций или внешнего нарушения ownership; обычный R1 scheduler не создает конвейер нескольких pending broadcast attempts.

### Диагностика

1. Проверить цепочку attempts по sender/nonce и самый ранний unresolved nonce. Сопоставить persisted intents с `latest`/`pending`; при UNKNOWN сначала RB-01.
2. Проверить actual balance, зарезервированный budget, текущий active fork, свежесть fee quote и transport feasibility. Рост maxFee не подменяет фактическую цену уже исполненных транзакций.
3. Выяснить, нет ли второго процесса/внешнего кошелька, использующего тот же signer. DB lease не защищает от внешнего владельца ключа.

### Восстановление

4. Создать replacement plan: тот же sender, chainId, nonce, to, value, calldata, gas limit, exact blob и event set; изменяются только допустимые fee fields. Переключение blob→calldata на этом nonce запрещено, даже если eventIds совпадают.
5. Проверить client replacement policy, hard fee caps и суммарную budget reservation. Если bump невозможно выполнить в cap, оставить BLOCKED/needs-funds-or-policy-decision; не увеличивать лимит автоматически.
6. Сохранить новую signed transaction и связь replacement до send. Timeout обрабатывается RB-01 для всей lineage. Отмена self-transfer и заполнение «дыры» произвольным payload отсутствуют в R1.

```bash
pnpm ops -- nonce inspect --publisher '<publisherAddress>' --json
pnpm ops -- attempts replacement-plan --id '<attemptId>' --dry-run --reason '<incidentId>'
pnpm ops -- attempts replacement-apply --plan '<planId>' --apply --expected-revision '<revision>' --reason '<incidentId>'
```

### Проверка

7. Дождаться canonical receipt конкретного hash, проверить lineage и точный опубликованный batch при status1. Только одна версия может быть canonical для одного account nonce; все receipts и orphan/replaced states сохраняются. До финальности receipt расходы provisional и upper money reservation удерживается. Status0 не освобождает события/service credits до finalized revert.
8. Проверить продвижение следующих nonces после canonical mined receipt любого status при достаточном оставшемся бюджете и без event ordering нарушения, затем разрешить dispatch. Если исходная транзакция неожиданно включилась первой, новая версия не создает отдельный scheduler credit/event effect. Для nonfinal receipt дальнейшая reconciliation продолжается, включая status0.

## RB-03. RPC недоступен, heads или fee quote устарели

**Триггер:** RPC timeouts, fee quote старше двух наблюдаемых heads, network mismatch, reader lag, adapter перестал поддерживать текущий fork.

### Диагностика

1. Разделить HTTP доступность, продвижение head, finalized tag и blob retrieval capability. Успешный HTTP 200 не означает свежий chain state. Проверить wall clock и recorded observed heads.
2. Сверить chainId/genesis/registry/code hash, versions и текущий fork с release capability manifest. Не менять эти значения для того, чтобы readiness стал зеленым.
3. Проверить DNS/TLS/auth/rate limits у закрепленного endpoint, bounded retries и provider error code. Credentials не включать в incident logs.

### Восстановление

4. Отключить optimistic cost waiting на stale quote; не подписывать transaction по неизвестным fork constants. Intake допускается только по действующим capacity/safety gates, deadlines продолжают отсчитываться и misses регистрируются.
5. При известном временном outage применить backoff full jitter (1s base, 60s cap). При смене trusted provider использовать только заранее разрешенную конфигурацию и записать config revision; новый provider должен пройти identity, canonical checkpoint и retrieval checks.
6. Недоступность blob path допускает calldata только после свежей estimateGas/cap/budget проверки и если fallback разрешен policy. Unknown attempt того же publisher не превращается в другой transport/payload на его nonce до reconciliation. Отдельная manual producer publication через выделенный fallback signer возможна по процедуре раздела06, сохраняет eventId и явно учитывает риск двух оплаченных occurrences; она не объявляет исходный attempt разрешенным.

```bash
pnpm ops -- chain capabilities --verify --profile '<profile>' --json
pnpm ops -- rpc diagnose --endpoint '<configuredEndpointName>' --json
pnpm ops -- config transition --plan '<validatedPlanId>' --dry-run --reason '<incidentId>'
```

### Проверка

7. Подтвердить минимум три последовательных свежих head observations, согласованную finality и успешный sample retrieval. Это проектный recovery gate, а не доказательство консенсуса большинства RPC.
8. Reconcile pending attempts, обновить fee quote и только затем resume. В incident report сохранить длительность outage и нарушенные SLO; не удалять rejection/deadline-miss точки из benchmark.

## RB-04. Reorg и конфликт финальности

**Триггер:** parentHash mismatch, исчезновение receipt из canonical chain, иной block hash на уже известной высоте; отдельно — конфликт с ранее FINALIZED block.

### Диагностика

1. Проверить network context и trusted provider, сохранить обе версии headers/receipts, последнее согласованное finalized checkpoint. Определить, затронут ли только INCLUDED suffix либо уже FINALIZED данные.
2. Проверить reader cursor и все occurrences в затронутом диапазоне. Scan cursor и consumer contiguous sequence не являются одним указателем.

### Восстановление

3. Для нефинального reorg найти общий canonical ancestor; одним согласованным переходом пометить старые occurrences ORPHANED и откатить только provisional indexing cursor. Events и signatures сохраняются. Пересканировать новый suffix; повторный eventId создает новое occurrence, не новый business event. Если orphaned receipt имел status0, nonfinal REVERTED также возвращается к reconciliation (SUBMITTED при найденном pending tx, иначе UNKNOWN); это не терминальный освобожденный attempt. Сохраненные event/service/money reservations не дают преждевременно переиспользовать обязательства, а provisional cost пересчитывается по новой canonical ветви.
4. Финализированные эффекты по default consumer не должны были применяться из нефинального suffix. Если диагностический режим включал ранние эффекты, отчет обязан указать отсутствие обещания их автоматической компенсации; такой режим не дает R1 default correctness result.
5. При конфликте FINALIZED — немедленный HALT dispatch и consumer effects. Сохранить evidence; не переписать прошлую финальность и не выбрать удобный provider автоматически. Owner должен установить причину: неправильная сеть/config, faulty provider либо внешняя finality проблема.
6. Возобновление после finality alarm требует отдельного incident resolution record, согласованного anchor и оценки уже выполненных effects. При невозможности доказать состояние оставаться HALT. «Больше подтверждений» не является исправлением уже обнаруженного противоречия.

```bash
pnpm ops -- chain reorg-inspect --from-block '<blockNumber>' --json
pnpm ops -- reader rescan --from-block '<finalized-range-start>' --to-block '<last-finalized>' --dry-run --reason '<incidentId>'
pnpm ops -- chain finality-evidence --incident '<incidentId>' --export
```

Нефинальный reorg обрабатывает штатный scanner с сохранением orphan evidence. Операторский rescan повторно проверяет уже сохранённый finalized диапазон (не более 10000 blocks); существующий HALT либо противоречие finalized history запрещают его применение.

### Проверка

7. Проверить parent links, canonical receipt/log binding, orphan history и повторную доступность bytes. Ни один consumer commit не должен происходить в HALT.
8. Для обычного reorg подтвердить отсутствие повторного эффекта и корректный новый scan cursor. Для финального конфликта приложить ручное решение и отдельную регрессию; стандартный `runtime resume` не обходит блокировку.

## RB-05. Поврежден или потерян архив

**Триггер:** отсутствующий object, mismatch checksum/KZG/versioned hash/frame либо невозможность получить исторический blob.

### Диагностика

1. Определить affected occurrence и точный object identity. Различить unavailable source, missing object и cryptographic corruption. Проверить credentials, prefix, storage health и retention/hold manifests.
2. Сохранить corrupted bytes в quarantine при наличии, их hash и metadata; не заменять evidence без следа. Проверить, нет ли общей причины у диапазона объектов.
3. Проверить independent archive, verified backup и квалифицированный network retriever. При PeerDAS недостаток cells/columns не является корректным полным blob.

### Восстановление

4. Получить candidate copy только из разрешенного adapter, проверить bounded length, KZG/versioned hash, canonical occurrence binding, frame/ABI, context и event signatures. Чужой валидный blob с другой occurrence не подходит.
5. Сохранить исправленную копию с provenance и новой проверенной inventory записью. Перевести конкретное occurrence в AVAILABLE только после всех проверок; затем повторить reader verification/consumer readiness.
6. Если сохранилась только publisher DB с payload, это не доказательство восстановленного исходного blob. Новый batch/republication оформляется отдельным действием с сохранением eventIds и costs; он не восстанавливает старый missing occurrence задним числом.
7. Если всех копий нет, оставить UNAVAILABLE и явно ограничить обещание recovery соответствующим диапазоном. Checkpoint completeness не подтверждать через отсутствующие bytes.

```bash
pnpm ops -- archive inspect --publication '<publicationId>' --json
pnpm ops -- archive recover --publication '<publicationId>' --source '<configuredSource>' --dry-run --reason '<incidentId>'
pnpm ops -- archive verify-range --from-block '<start>' --to-block '<end>' --json
```

### Проверка

8. Выполнить независимое повторное чтение восстановленного object и cold decode. Проверить affected lanes/checkpoints, archive redundancy и retention holds.
9. Установить, почему потерялась копия: lifecycle, disk failure, доступы либо bug. До закрытия проверить соседний диапазон, а не только один удачно восстановленный sample.

## RB-06. GAP: отсутствует предшественник

**Триггер:** BLOCKED_GAP, successor без предыдущей последовательности либо checkpoint выше доступной contiguous chain.

### Диагностика

1. Зафиксировать полную lane, последний verified contiguous sequence/eventId, первую отсутствующую позицию и checkpoint target. Проверить, что не смешаны stream разных producers/epochs.
2. Отличить отсутствующий event от известного event с UNAVAILABLE bytes, INVALID signature/schema, ORPHANED occurrence или незавершенной finality. Эти случаи требуют разных процедур.
3. Проверить полноту scan ranges от deployment block до target, filters/app scope и состояние archives. Intake publisher мог ранее вернуть PREDECESSOR_UNKNOWN; это не означает, что successor был durable accepted.

### Восстановление

4. Пересканировать ограниченный диапазон через reader; попытаться получить missing batch из independent archive. Если у producer есть durable outbox, отправить сначала отсутствующий predecessor, сохранив тот же eventId/signature, затем successor.
5. Reader принимает поздний predecessor, проверяет previousEventId и достраивает hash chain. Consumer разблокируется только при finalized+available+valid+authorized и отсутствии conflict.
6. Не синтезировать пустое событие для заполнения дырки. Не считать checkpoint доказательством опубликованности всех промежуточных данных. При необратимой потере оставить lane blocked и report incomplete.

```bash
pnpm ops -- lanes inspect --lane '<laneId>' --json
pnpm ops -- reader recover-gap --lane '<laneId>' --dry-run --reason '<incidentId>'
pnpm ops -- reader recover-gap --lane '<laneId>' --from-block '<first из preview>' --to-block '<last из preview>' --apply --expected-revision '<scanRevision>' --reason '<incidentId>'
pnpm ops -- checkpoints verify --lane '<laneId>' --checkpoint '<checkpointId>' --json
```

### Проверка

7. Проверить последовательности без пропусков и связи previousEventId от genesis либо ранее доказанного anchor до checkpoint. Указать точный достигнутый checkpoint; более поздняя история не получает неявного статуса complete.
8. Проверить, что consumer cursor продвинулся только через реально примененные events, а producer retries и время до acceptance сохранились в измерениях.

## RB-07. Equivocation / спорная позиция

**Триггер:** одна `(lane, sequence)` соответствует двум разным eventIds, обе версии имеют валидные подписи; возможен также конфликт producer checkpoints.

### Диагностика

1. Проверить exact domain/lane/epoch/schema/payload hashes и подписи обеих версий. Неверная подпись — INVALID, а не доказанная equivocation разрешенного producer.
2. Сохранить обе версии, signatures, occurrences, источники, manifest revisions и время обнаружения. Определить, применялась ли первая версия в какой-либо subscription.

### Восстановление

3. Перевести lane в BLOCKED_CONFLICT и остановить последующие эффекты. Intake второго event возвращает SEQUENCE_CONFLICT и сохраняет evidence согласно модели данных, не перезаписывая первого.
4. В R1 отсутствует команда «принять эту ветку и забыть другую». Owner расследует источник/компрометацию; новая epoch требует отдельной operational transition procedure и не переписывает прежнюю историю.
5. Если первая версия уже привела к внешнему эффекту, записать affected subscriptions/effects и необходимость прикладной компенсации. Нельзя объявить, что обнаружение конфликта автоматически откатило эффект.

```bash
pnpm ops -- conflicts inspect --lane '<laneId>' --sequence '<sequence>' --json
pnpm ops -- conflicts export --incident '<incidentId>' --redacted
```

### Проверка

6. Попытка retry/replay не обходит BLOCKED_CONFLICT. UI показывает обе версии и действующий stop. Соседние независимые lane продолжают работу, если причина не затрагивает общий signer/manifest.
7. Конфликт checkpoints не устраняется выбором большего sequence. Итог incident сохраняет ограничения completeness и provenance новой operational конфигурации.

## RB-08. Отказ БД, disk-full или неопределенный commit

**Триггер:** PostgreSQL/SQLite недоступна, commit timeout, disk-full, failed fsync либо несовместимая schema.

### Диагностика

1. Проверить, какая БД и роль отказала. Publisher durable intake, reader indexing и consumer local commit — разные точки отказа. Зафиксировать volume state и свободное место, не удаляя journal/WAL вручную.
2. Закрыть соответствующие readiness/commit gates. Не отвечать 202 на событие, commit которого не подтвержден. Caller сохраняет outbox и повторяет тот же eventId.
3. Для commit uncertainty выполнить lookup после восстановления: eventId, operationId либо inbox unique key. Отсутствие сетевого ACK не означает отсутствие записи.

### Восстановление

4. Восстановить connectivity/credentials/space, сохранив durability settings. Не отключать fsync, synchronous commit или SQLite synchronous для ускорения recovery.
5. Дать engine выполнить crash recovery; проверить schema и integrity. Если volume потерян/поврежден — RB-09, а не создание пустой production DB.
6. Publisher reconcile SIGNED/SUBMITTING/UNKNOWN до новых nonce reservations. Consumer читает локальный inbox: уже committed effect не повторяется; uncommitted transaction выполняется снова безопасным способом.

```bash
pnpm ops -- storage diagnose --component '<publisher|reader|consumer>' --json
pnpm ops -- storage verify --component '<component>' --read-only --json
pnpm ops -- recovery preflight --profile '<profile>' --json
```

### Проверка

7. Проверить committed counts/constraints, queue reservations, local inbox+business+cursor atomicity. Crash RPO=0 относится к сохраненному исправному persistent storage; не переносить его на disk loss.
8. Resume по компонентам; проверить error rates и consumer duplicate prevention. Зафиксировать lost/unconfirmed responses и фактический restart RTO.

## RB-09. Восстановление из backup и DR учение

**Триггер:** потеря working volume либо плановое доказательство целей DR RPO≤24h/RTO≤4h.

### Диагностика и подготовка

1. Начать incident clock, остановить все потенциальные writers и исключить одновременную работу старого и нового publisher signer. Сохранить исходный поврежденный volume readonly при наличии.
2. Выбрать последний complete verified bundle, проверить checksum, release/config/manifest/schema versions, archive coverage, producer/consumer snapshots и время high-water marks. Наличие backup filename не доказывает восстановимость.
3. Подготовить чистые isolated volumes с теми же pinned DB/runtime versions. До верификации не подключать signer и не включать consumer external effects.

### Восстановление

4. Восстановить PostgreSQL schemas/roles, согласованные SQLite snapshots, public manifests и archive bytes/inventory. Секреты получить отдельным защищенным способом. Не соединять новый publisher DB со случайным старым consumer snapshot без анализа cut.
5. Проверить DB integrity/constraints, schema compatibility и raw archive hashes. Подключить trusted read-only chain source; пересканировать после backup scan cursor, сохраняя canonical/orphan history.
6. Reconcile все сохраненные attempts и account nonces. Если chain содержит transaction, отсутствующую в backup publisher ledger, установить identity/payload из chain evidence и восстановить reconciliation record; до этого запретить new nonce assignment.
7. Проверить producer outbox и consumer inbox/business/cursors. Внешние эффекты, выполненные после backup cutoff, нельзя безопасно «забыть»: сверить downstream idempotency ledger либо остановить их автоматическое повторение и зафиксировать предел восстановления.

```bash
pnpm ops -- backup verify --bundle '<full bundle path>' --sha256 '<manifest SHA256>' --key-file '<recovery key>' --json
pnpm ops -- backup restore --bundle '<full bundle path>' --sha256 '<manifest SHA256>' --key-file '<recovery key>' --target '<new isolated directory>' --dry-run --reason '<incidentId>'
pnpm ops -- backup restore --bundle '<full bundle path>' --sha256 '<manifest SHA256>' --key-file '<recovery key>' --target '<same directory>' --apply --expected-revision '<manifest SHA256>' --reason '<incidentId>'
pnpm ops -- recovery verify --target '<same directory>' --checkpoint-set '<checkpoint set JSON file>' --json
```

### Проверка и завершение

8. Cold-read sample и весь declared recovery range проверяют signatures, chain binding и checkpoint completeness. Сравнить business state digest/cursors с сохраненными контрольными точками; новые события после cutoff учитываются отдельно.
9. Измерить RPO по последним подтвержденно восстановленным данным, RTO до готовности безопасно продолжить, а не до запуска контейнера. Неуспешный bundle не считается успешным учением.
10. Только после отчета preflight переключить endpoint на новый deployment и постепенно resume. Сохранить DR report: выбранный backup, потери/неопределенности, timings, hashes и подтверждение отсутствия двух активных writers.

## RB-10. Подозрение на компрометацию ключа

**Триггер:** раскрытие producer/publisher private key, неизвестная валидная подпись, чужая transaction по signer nonce либо утечка API/session credential.

### Диагностика и остановка

1. Классифицировать ключ. API key, admin session, producer signing key и publisher gas-paying key имеют разные права; отзыв API key не отзывает ECDSA подписи.
2. Для API/session credential немедленно revoke в control plane и проверить другие sessions/scopes. Для producer key остановить intake/application соответствующего producer и сохранить evidence. Для publisher key остановить новые signatures/sends для account, расследовать unknown nonces.
3. Сохранить журналы, manifest revisions, все затронутые signed messages и chain observations. `createdAtMs`/`issuedAtMs` подписываются самим владельцем ключа и не доказывают, что сообщение создано до компрометации.

### Восстановление

4. Permissionless registry не имеет admin revoke. Остановка сервиса не запрещает атакующему публиковать, а новые локальные allowlists не удаляют исторические on-chain записи. Не выдавать это за полное on-chain аннулирование ключа.
5. Owner фиксирует доверенный исторический anchor по доступным внешним evidence и последнему ранее проверенному finalized checkpoint. Если безопасно получить новый checkpoint старым ключом невозможно, использовать только уже существующий доказанный checkpoint и явно отметить незавершенный suffix. Если подходящего checkpoint нет, штатный переход R1 остается blocked; фиктивное завершение старой lane не создается.
6. Перевод на новый producer address/epoch проходит offline controlled transition после выполнения checkpoint precondition: новый manifest, новый config hash, отдельный review границ истории, отдельная новая lane. Не переносить старый contiguous cursor автоматически в новую epoch и не переподписывать старые events как будто это те же eventIds.
7. Для publisher signer новый account получает новый nonce ledger; старые signed transactions продолжают мониториться. Восстановление/перевод средств за пределами BlobBus не является встроенным автоматическим действием R1.

```bash
pnpm ops -- credentials revoke --key-id '<apiKeyId>' --dry-run --reason '<incidentId>'
pnpm ops -- identity transition-plan --manifest '<newManifestPath>' --dry-run --reason '<incidentId>'
pnpm ops -- identity verify-transition --plan '<planId>' --json
```

### Проверка

8. Подтвердить прекращение действия отозванного API/session credential, отсутствие секретов в exports и невозможность принять неизвестный producer/epoch. Старые compromised signatures не получают новый trusted статус лишь по timestamp.
9. До resume выполнить signer/address/domain checks, genesis/epoch checks и reconciliation старых attempts. Отчет явно перечисляет затронутые эффекты и нерешенные сомнения; подпись не дает возможности восстановить утраченную секретность ключа.

## RB-11. Полная перестройка reader index

**Триггер:** потерян reader index, требуется доказать независимость от publisher либо обнаружена ошибка индексирования.

### Подготовка и диагностика

1. Создать новый reader schema/namespace, не стирать исходные evidence. Зафиксировать registry deployment block, chain/config/schema/producer manifests и целевой finalized block hash.
2. Проверить доступность полного declared recovery range в independent archive и квалифицированном chain source. Reader не получает publisher DB URL или dump.
3. Consumer effects оставить paused либо направить rebuild в изолированный read-only reader до завершения сравнения. Existing consumer inbox сохраняется.

### Восстановление

4. Пересканировать canonical logs начиная с deployment block ограниченными windows, сохраняя scan coverage и retries. Для direct tx to registry получить transport bytes, receipt/log binding и выполнить полный verifier.
5. Internal-call publications сохранить как `UNSUPPORTED_INTERNAL_CALL`; не реконструировать calldata через неподдерживаемый trace API по догадке. Missing blobs остаются UNAVAILABLE.
6. Дедуплицировать eventIds, сохранить все occurrences, обнаружить GAP/equivocation, проверить checkpoints. Scan completion и business completeness выводить отдельно.
7. Сравнить новый и старый verified index на общем finalized range, объяснить каждое отличие. Атомарно переключить reader service reference после согласованного barrier; обновить subscription binding без сброса локального inbox.

```bash
pnpm ops -- reader rebuild-plan --target '<new exact directory>' --to-finalized '<blockHash>' --archive '<raw archive directory>' --checkpoint-set '<checkpoint set JSON file>' --dry-run
pnpm ops -- reader rebuild --plan '<planId>' --apply --expected-revision '<same planId>' --reason '<incidentId>'
pnpm ops -- reader compare --left current --right '<new exact directory>' --output '<complete diff.jsonl>' --json
```

Rebuild выполняется в отдельном reader-only PostgreSQL cluster и сохраняет STOPPED/DENY_ALL target с immutable receipt. `--archive` и `--checkpoint-set` необязательны, но отсутствие signed bounds не даёт producer completeness. Compare экспортирует исходный Reader на том же точном finalized range и сохраняет полный streaming diff. [Подробные preconditions, provenance, повтор после неизвестного исхода и подготовка рабочей копии к переключению](docs/operations/READER_RECOVERY.md).

### Проверка

8. Проверить coverage blocks, event/occurrence counts, canonicality, schema/signature failures, archive gaps и checkpoints. Отсутствие publisher DB в permissions проверяется отдельно.
9. После switch повторная доставка уже примененных events не меняет business state. Recovery report содержит диапазон, доступные источники и доказанные ограничения, а не только «index built successfully».

## RB-12. RETRY и DLQ consumer

**Триггер:** handler error, истекший delivery lease либо десять неудачных delivery attempts, после которых событие находится в DLQ.

### Диагностика

1. Определить subscriptionId, eventId, lane/sequence, deliveryId, attempt count и error class. Проверить локальный inbox/business/cursor: commit мог завершиться до потери ACK.
2. Разделить transient dependency failure, deterministic schema/business rejection, GAP/CONFLICT и downstream idempotency failure. GAP/CONFLICT не устранять простым DLQ replay.
3. Если inbox уже APPLIED с соответствующим business change, reader ACK можно повторить после проверки; handler повторно не выполняется. Если записи нет, исследовать transaction rollback.

### Восстановление

4. Исправить handler/config/dependency; release исправления проходит regression на исходном event fixture без реального внешнего эффекта. Подписанные bytes исходного события не редактируются для прохождения проверки.
5. Создать replay operation для того же eventId и subscription, новой delivery attempt group с audit reason и лимитом. Внутри группы применяется bounded retry; автоматического бесконечного сброса счетчика нет.
6. Lease равна 30000 ms; продления delivery lease в R1 нет. Локальный handler должен завершить короткую транзакцию в пределах этого интервала с запасом на transport/ACK. Длительная внешняя работа оформляется через effect_outbox, создаваемый в той же локальной транзакции; downstream idempotency проверяется отдельно. Потеря lease не отменяет уже committed business transaction, поэтому локальные unique constraints остаются обязательными.
7. Последующие sequence этой lane не применяются через DLQ. Пропуск, ручная отметка APPLIED и перенос cursor запрещены. Другие независимые lanes могут продолжать работу.

```bash
pnpm ops -- deliveries inspect --subscription '<subscriptionId>' --delivery '<deliveryId>' --json
pnpm ops -- deliveries replay --subscription '<subscriptionId>' --delivery '<deliveryId>' --dry-run --reason '<incidentId>'
pnpm ops -- deliveries replay --subscription '<subscriptionId>' --delivery '<deliveryId>' --apply --expected-revision '<revision>' --reason '<incidentId>'
```

Для CLI задайте профиль через `--profile` или `BB_ENV` и путь к файлу сессии через `BB_OPS_SESSION_FILE`. При внешнем HTTPS задайте `BB_PUBLIC_ORIGIN` для этого deployment. Команда `pnpm ops -- session login --credentials-file <path>` читает закрытый JSON-файл текущего пользователя с полями `origin`, `login`, `password`. Выбирайте новое имя файла сессии. Оба файла должны быть доступны только владельцу. При изменённом origin команда прекращает работу до отправки секрета.

Preview возвращает `commandDigest`, actor/app scope, `expectedRevision` (поколение), текущую блокировку и метаданные доставки. При выполнении reader повторно проверяет состояние под транзакционной блокировкой. Одинаковые аргументы apply у того же оператора дают один ключ и одну операцию, включая повтор после неизвестного ответа. По умолчанию CLI ждёт результата. Флаг `--no-wait` возвращает код 7 для PENDING. Читайте состояние через `pnpm ops -- operation get --id <operationId> --json`. Завершите сеанс командой `pnpm ops -- session logout`.

### Проверка

8. В одной локальной transaction должны появиться inbox APPLIED, business update и новый contiguous cursor; ACK отправляется после commit. Crash между commit и ACK приводит к повторной доставке с dedup, не повторному business update.
9. Для внешнего HTTP effect проверить downstream idempotency key и результат; один transactional outbox не доказывает exactly-once у внешнего сервиса. Если downstream не поддерживает такую защиту, отчет фиксирует риск и автоматический replay внешнего эффекта блокируется до ручного решения.
10. Закрыть DLQ только после подтвержденного применения либо оставить с объяснимой причиной. Сохранить оригинальные error/attempt history, duration восстановления и проверку последовательности до следующего checkpoint.

## 15.3. Формат отчета учения

Для каждого обязательного runbook сохранить Markdown report: incident/run id, версия runbook, release/config hashes, environment и failure model, точка injection, observed state до/после, использованные операции, timestamps, измеренные RTO/RPO где применимо, проверенные invariants, расхождения и ссылки на sanitized evidence. Статусы отчета: passed, failed, blocked; blocked не считается passed.

Завершение процедуры означает восстановление конкретного проверенного свойства. Запущенный контейнер, принятый job, найденный txHash и отправленный ACK сами по себе не доказывают безопасное восстановление. Связанные требования и fault scenarios проверяются по [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md) и [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md).

## RB-13. Cloud workspace недоступен или outcome неизвестен

**Сигналы:** cloud error/latency alert,503 CLOUD_UNAVAILABLE/OUTCOME_UNKNOWN, provisioning pending, stale UI. **Владелец:** OPS/BE. Зафиксировать время/requestId/operationId; DSN/password не прикладывать.

1. Отдельно проверить local auth/producer/publisher/reconciler/reader и cloud dependency. Не останавливать chain reconciliation только из-за отсутствия profile/view.
2. Проверить DNS/connect/TLS CA/hostname, expiry credentials, состояние PostgreSQL на серверной машине A либо provider incident при managed размещении, connection usage; не отключать verification TLS. Проверить migration revision и runtime grants без использования owner role как подтверждения исправности application permissions.
3. После timeout commit найти receipt по тому же actor/key, затем перечитать row/revision. Не создавать новую mutation с новым key до разрешения результата. Для profile provisioning local account может существовать; повторить только неуспевшую cloud-команду.
4. При credential rotation обновить server secret, безопасно пересоздать pool, проверить один scoped read/write и actor isolation. Во время восстановления не переводить schema в public и не выдавать BYPASSRLS.
5. UI refresh возвращает actual remote данные; сохранённый user draft в памяти предлагается применить с текущей revision. Concurrent409 разрешается пользователем, не automatic last-write-wins.

**Успех:** две физически разные машины A и B видят один committed resource/revision; сервер и PostgreSQL могут находиться на A, B обращается через BFF. No duplicate command; нет потерь local protocol progress; health перестал stale после реального read. Evidence — sanitized timings, error/receipt IDs, T-CLOUD-006/008/009/012. Прежний запуск, подтверждённый владельцем, обозначается `USER_CONFIRMED` отдельно от новых измерений восстановления. При неисправном cloud курс готовности BLOCKED по этому пункту, записанное видео не превращает его в PASS.

## RB-14. Подготовка и восстановление стенда защиты

**Владелец:** автор работы/QA. Выполнять по подтверждённому личному расписанию и главе23; учебные dates не выводятся из estimates разработки.

1. Закрепить code/config/schema/contract hashes, рабочую сеть и course-demo origin; зафиксировать роли двух физических машин: A — сервер и настоящая PostgreSQL, B — клиент HTTPS UI. Проверить HTTPS, local DB volumes и отдельную schema/roles/TLS общей `bb_cloud`. Hosted provider является допустимым вариантом, но третий узел и конкретный тип клиентского устройства не требуются. Источник `USER_CONFIRMED` для прежней топологии сохранять отдельно от текущих наблюдений.
2. Использовать отдельные синтетические jobs/accounts без секретных payload. Bootstrap owner выполняется штатной локальной процедурой; cloud provisioning через разрешённую команду. Проверить фактический баланс и установленный funds cap до chain actions.
3. Сделать local SQLite/PG и cloud backups штатными средствами, проверить isolated restore с отдельными границами данных и доступа; изолированная БД/инстанс на A допустимы, третья физическая машина для этого шага не обязательна. Не копировать живую SQLite без WAL/backup API. Не сбрасывать nonce/lanes или immutable tables ради красивого начала презентации.
4. Выполнить учебные CRUD/registration/cloud2device journeys, основной finalized event workflow и один recovery сценарий. Для chain с переменной finality подготовить уже финализированный набор и отдельно показать новые живые состояния с правильной маркировкой.
5. Сохранить реальные screenshots и опциональное короткое видео, презентацию и evidence manifest. Никакие кадры не дорисовывать как будто это реализация.
6. При сбое во время защиты назвать фактический отказ, показать диагностику/backup recording как дополнительный материал, выполнить соответствующий runbook при разрешённом времени. Не объявлять live PASS по видео. После restore пересверить chain/account state перед возобновлением отправки.

**Успех:** репетиция воспроизводима на frozen release, все обязательные сценарии имеют evidence, неизвестные персональные deadlines заполнены подтверждёнными данными. Факт успешной репетиции отдельно от факта загрузки отчёта/защиты/оценки.


---

<a id="chapter-18"></a>

# 16. Приемка, доказательства готовности и выпуск

*Модульный источник: [docs/16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md).*


Версия: 1.1.0. Этот документ определяет **будущую приемку реализации**. Составление ТЗ, наличие интерфейсного макета, успешная компиляция либо расчетная экономия не означают прохождение приемки. На дату подготовки этого документа программные тесты BlobBus по нему не выполнялись.

Основа — [SPEC_BASELINE.md](SPEC_BASELINE.md), [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md), [13_BENCHMARKS.md](docs/13_BENCHMARKS.md). Соответствие каждому требованию отражается в [21_TRACEABILITY.md](docs/21_TRACEABILITY.md). Порядок выполнения работ задан в [17_IMPLEMENTATION_PLAN.md](docs/17_IMPLEMENTATION_PLAN.md).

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

Базовый fixture: 3 разрешенных producer, у каждого 2 lane, по 10 событий в lane; всего 60 уникальных событий. В каждой lane три разных job проходят `JobCreated→JobStarted→JobCompleted`, затем создается четвертый job. Поля соответствуют строгим demo schemas из [03_PROTOCOL.md](docs/03_PROTOCOL.md); `consumedUnits="1"` у каждого завершения. Ожидаются18 completed jobs,6 created jobs,60 inbox records и6 cursor на sequence10. Business projection, inbox и cursor меняются в одной транзакции. Schema bytes, payload/signature vectors, ожидаемые eventId и business-state digest закреплены. Отрицательные сценарии используют отдельный fixture/снимок, чтобы conflict не загрязнял happy path.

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

G0–G8 сохраняют исходную силу. Полный R1 v1.1 также включает APP/CLOUD нормы: локальный CRUD и remote persistence нельзя отложить какP2. До технической передачи проверяются T-APP-001..012 и T-CLOUD-001..012; до учебной сдачи — T-COURSE-001..012, отчёт и защита по [22](docs/22_COURSEWORK_ALIGNMENT.md)/[23](docs/23_REPORT_AND_DEFENSE.md). Наличие этой документации подтверждает только определённость требований.

C0 — тема/календарь/полный scope; C1 — работающая система, localCRUD, cloud2device, UI и UML; C2 — отчёт и оформление; C3 — evidence/reproducibility; C4 — репетиция и live demo; C5 — подтверждённые загрузка/защита/результат. C5 зависит от внешнего учебного процесса и не закрывается заранее в техническом release record. Статусы «R1 технически принят», «учебный комплект готов», «отчёт загружен» и «защита состоялась» различны.

Дополнительные сквозные сценарии: A11 local create/read/update/delete + restart persistence; A12 publish/delete race и immutable history; A13 owner account→login→password→cloud profile; A14 два устройства, shared view/note, revision conflict и cloud outage. Их подробные assertions — глава24 и тесты12. Инженерные A1–A10 остаются обязательными.

В release evidence включить schema/migration versions обеих прикладных БД, screenshots/steps, actual remote commit, two-device observations, UML exports, report format review, bibliography/code source map и rehearsal record. Оценку определяет преподаватель; потенциальные100баллов не обозначаются как полученные.


---

<a id="chapter-19"></a>

# 17. Процесс разработки от подготовки до передачи

*Модульный источник: [docs/17_IMPLEMENTATION_PLAN.md](docs/17_IMPLEMENTATION_PLAN.md).*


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


---

<a id="chapter-20"></a>

# 18. Декомпозиция на задачи реализации

*Модульный источник: [docs/18_BACKLOG.md](docs/18_BACKLOG.md).*


Таблица — готовая основа issue tracker. Это задачи будущей разработки, а не выполненные tickets. `BB-xxx` — стабильные номера; P0/P1/P2 имеют смысл из раздела00. В каждой задаче Definition of Done раздела17 применяется дополнительно к указанному результату. Оценка трудоемкости уточняется после M0; story points не выдаются за человеко-дни.

## 1. Foundation и протокол

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-001 | P0 CH | Квалифицировать один chain/fork/RPC/EL+CL: send/retrieve blob и calldata, сохранить sanitized evidence | Нет | G0, REQ-ARCH-006, REQ-CHAIN-006 |
| BB-002 | P0 TL | Заморозить package/compiler/image/setup versions и capability manifest | BB-001 | Clean repeat, REQ-NFR-006 |
| BB-003 | P0 BE | Создать pnpm monorepo, strict TS, dependency boundaries и scripts contract | BB-002 | Types/build/import checks |
| BB-004 | P0 CH | CI least privileges, secretless PR jobs, pinned actions, artifact checksums | BB-003 | REQ-OPS-010, CI evidence |
| BB-005 | P0 TL | Общие ID/uint64/hex/domain utilities без float и IO | BB-003 | Boundary2^53/2^64, REQ-PROTO-014 |
| BB-006 | P0 TL | Event/Checkpoint typed data и independent digest vectors | BB-005 | JS/Solidity equality, REQ-PROTO-001 |
| BB-007 | P0 BE | Strict ABI codec, exact size estimator, bounded decoder | BB-005 | Fuzz offsets/padding/count, REQ-PROTO-003 |
| BB-008 | P0 CH | Blob frame pack/unpack и KZG backend wrapper | BB-001,007 | Roundtrip/corrupt fixtures, REQ-PROTO-004 |
| BB-009 | P0 BE | Manifest validator, producer grants, schema byte hashing и demo JSON schemas | BB-005 | Digest/schema tamper tests |
| BB-010 | P0 QA | Fixture corpus: positive digest/ABI/frame и негативные мутации | BB-006..009 | Independent implementations, no funded keys |

## 2. Контракт и данные

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-011 | P0 CH | Registry batch methods/events/errors строго по ABI | BB-006..008 | Foundry tests, REQ-CHAIN-001..003 |
| BB-012 | P0 CH | Checkpoint publish/hash/domain helpers и strict signature validation | BB-006,011 | REQ-CHAIN-004, replay/old checkpoint |
| BB-013 | P0 CH | Deploy tooling, codehash/domain verification и deployment manifest | BB-011,012 | Fresh deployment receipts |
| BB-014 | P0 BE | Раздельные DB schemas/roles, numeric domains, migration runner | BB-003,009 | Unauthorized cross-schema access fails |
| BB-015 | P0 BE | Immutable event contents/signatures, lane positions/candidates/conflict evidence | BB-014 | Two genuine variants preserved |
| BB-016 | P0 BE | Queue/counters/head summaries, indexes и atomic acceptance transaction | BB-015 | Concurrent accept/duplicate/conflict |
| BB-017 | P0 BE | Batch/attempt/nonce/budget/service ledgers и fencing | BB-014,016 | Constraint/crash tests |
| BB-018 | P0 BE | Reader blocks/publications/occurrences/verification coverage | BB-014,015 | Repeated scan and orphaned history |
| BB-019 | P0 BE | Subscription/delivery/DLQ/snapshot/control models | BB-018 | One lease/lane, bounded snapshots |
| BB-020 | P0 CH | Upgrade test и compatible restore data fixtures | BB-014..019 | Migration report, no silent data loss |

## 3. Producer, publisher и chain coordinator

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-021 | P0 BE | Producer atomic business+immutable outbox, pending signature recovery | BB-006,009 | REQ-REL-001, crash before/after commit |
| BB-022 | P0 BE | Producer HTTP SDK, retry taxonomy, expectedEventId и status polling | BB-021 | 200/202/409/422/429/503 contract tests |
| BB-023 | P0 BE | Fastify strict intake/auth/quotas/idempotency | BB-016,022 | REQ-REL-002, duplicate does not renew deadline |
| BB-024 | P0 CH | Fork-aware tx builders для обоих transport, gas estimate/caps/balance | BB-001,008,013 | Real tx roundtrip, infeasible gas case |
| BB-025 | P0 BE | Durable prepared→signed→send coordinator, one unresolved nonce family/EOA | BB-017,024 | Raw bytes saved before broadcast |
| BB-026 | P0 CH | UNKNOWN reconciliation и safe identical rebroadcast | BB-025 | Lost response, unknown consumed nonce |
| BB-027 | P0 CH | Fee-only replacement lineage и reserve deltas | BB-026 | Late original inclusion, immutable bytes |
| BB-028 | P0 BE | MVP FIFO/prefix/guard batcher, минимальная propagation deadline потомка и current-cost transport selection | BB-023..027 | Both modes, no missing predecessor |
| BB-029 | P0 BE | Direct fallback SDK со стабильным envelope и отдельным durable sender | BB-021,024,026 | Publisher late duplicate, expenses preserved |
| BB-030 | P0 CH | Publisher archive write/retry и tx evidence export | BB-008,025 | Storage outage/retry, immutable object |

## 4. Reader и consumer

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-031 | P0 BE | Bounded log scanner, ancestry, finalized tag и atomic scan checkpoint | BB-013,018 | Range retry, no skipped block |
| BB-032 | P0 CH | Independent retrieval adapter CL/EL/archive под qualified fork | BB-001,008,030,031 | Full blob without publisher DB |
| BB-033 | P0 TL | Unified verifier: binding→structure→records→authorization/schema | BB-006..009,032 | Mixed invalid batch cases |
| BB-034 | P0 BE | Lane graph, late predecessors, conflicts, canonical prefix | BB-015,033 | 3→1→2, equivocation, independent lane continues |
| BB-035 | P0 CH | Nonfinal reorg handling и finalized conflict HALT | BB-031,034 | Controlled fork test |
| BB-036 | P0 BE | Read API, stable snapshots, safe payload visibility и SSE hints | BB-019,034 | Pagination consistency/expiry/slow client |
| BB-037 | P0 BE | Delivery poll/lease/ACK/NACK, remote cursor, retry/DLQ | BB-019,034 | Concurrent poll, stale ACK, no skip |
| BB-038 | P0 BE | Consumer SDK и SQLite inbox/business/cursor transaction | BB-009,037 | Commit-before-ACK fault tests |
| BB-039 | P0 QA | Demo GPU lifecycle projection и deterministic acceptance fixture | BB-021,038 | 60events, expected per-lane projections |
| BB-040 | P1 BE | Checkpoint reader states и full signed bound verification | BB-012,034 | Empty/older/conflicting/unresolved checkpoint |
| BB-041 | P0 CH | Independent full restore/backfill, gap report и archive coverage | BB-032..038 | Empty DB restore with publisher blocked |

## 5. Полный scheduler

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-042 | P1 TL | Pure policy input/output, deterministic tie-break и explain schema | BB-028 | Replay same snapshot identical plan |
| BB-043 | P1 BE | Indexed global deadline summary и оптимизация descendant propagation для bounded100000queue | BB-016,042 | Due lane outside discovery page |
| BB-044 | P1 TL | Producer-level DRR, normal reserve20%, dynamic virtual heads | BB-042,043 | Stream split, mixed sizes/classes |
| BB-045 | P1 BE | Durable credit/round/cursor, progress-only CAS, attempt ledger compensation | BB-017,044 | Empty plan/WAIT/replan no double-credit |
| BB-046 | P1 BE | Urgent global/per-producer byte token buckets и policy entitlements | BB-023,044 | Duplicate/flood/restart refill |
| BB-047 | P1 TL | Causal EWMA wait policy, stale/orphaned quote guard | BB-024,042..046 | Future leakage test, ablations |
| BB-048 | P1 QA | Scheduler saturation/100000queue profiling и fairness invariants | BB-043..047 | REQ-NFR-002, bounded memory/scans |

## 6. UI, security и эксплуатация

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-049 | P0 BE | Scoped API keys/RBAC, BFF sessions, CSRF, audit | BB-023,036 | Role matrix negative cases |
| BB-050 | P0 FE | Исходные navigation shells и Explorer: independent states, events/occurrences/gaps/conflicts | BB-036,049 | UI E2E and keyboard navigation |
| BB-051 | P0 FE | Базовый policy editor/control API MVP: revision/dry-run/activation/history/safe flush; full-scheduler fields расширяются после M5 | BB-028,049 | Conflict409, no manifest mutation |
| BB-052 | P1 FE | Benchmark Lab: preset selection/run status/comparison/export | BB-049,063 | No fake data or implied measured savings |
| BB-053 | P0 CH | Compose profiles, health/readiness, limits и graceful shutdown | BB-003,020,025,038 | Slow deps/SIGTERM/SIGKILL |
| BB-054 | P0 BE | Structured logs/traces/metrics, cardinality limits и redaction | BB-025,031,037 | Secret tests, bounded series |
| BB-055 | P1 CH | Alerts и numbered operational runbooks | BB-054 | Fault→alert→operator action evidence |
| BB-056 | P1 CH | Backup/export bundle и isolated restore drill | BB-020,030,041 | Measured DR RPO/RTO |
| BB-057 | P0 TL | Threat model review, quotas/body bounds, archive SSRF/XSS defenses | BB-049,050,051,053,054 | Security test report |
| BB-058 | P1 QA | Reference-host performance tests и reproducible profiles | BB-048,053 | Admission/scheduler/RTO targets with raw data |
| BB-059 | P1 CH | Release promotion/rollback rehearsal без tx/history deletion | BB-055,056 | Reconcile before resume |

## 7. Исследование, приемка и передача

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-060 | P1 QA | Freeze hypotheses, metrics, workload matrix, tuning budget и seeds | BB-042, reference sources | Preregistered experiment manifest |
| BB-061 | P1 TL | 8 comparator presets на общем codec/admission/fee engine | BB-047,060 | No privileged resources/future information |
| BB-062 | P1 QA | Workload/fee trace generators и deterministic replay harness | BB-060,061 | Same offered cohort per paired run |
| BB-063 | P1 BE | Benchmark run lifecycle, resumable export/checksums и analysis API | BB-062 | Incomplete run retained, status contract |
| BB-064 | P1 QA | Calibrate simulated gas against real execution на каждом fork | BB-024,063 | Error distribution и model correction |
| BB-065 | P1 QA | Training/held-out paired comparisons и ablations | BB-058,064 | Raw runs, intervals, negative results |
| BB-066 | P1 TL | Research report и корректная формулировка собственного вклада | BB-065 | Strong baseline comparison, limitations |
| BB-067 | P0 QA | Сквозная P0 acceptance campaign G0–G4 | BB-039,041,049,053,057 | All mandatory P0 assertions pass |
| BB-068 | P1 QA | R1 campaign G5–G7 и новые APP/CLOUD, предварительная traceability evidence | BB-040,055..059,065..067,081,082 | No unresolved S0/S1, G5–G7 ready; G8 после BB-069/070 |
| BB-069 | P1 TL | Clean-room setup/run/recovery, README/API/runbooks и полный release/course bundle | BB-068,087 | Другой инженер повторяет demo |
| BB-070 | P1 TL | Ownership handoff, known limitations, roadmap, version freeze и финальное закрытие G8 | BB-069 | Подписанный финальный G0–G8 acceptance record |

## 8. Дополнения полного R1 для курсовой

Исходные BB-001–070 сохранены. ДополнительныеP1 задачи обязательны адаптированной поставке; BB-088 фиксирует внешний учебный факт после готовности release и не является зависимостью технической сборки. Требования и оценки из PDF не заменяют полный инженерный scope.

Для BB-077–082 применяется подтверждённая владельцем топология §24.1–24.2: сервер и настоящая PostgreSQL на машине A, физически другой клиент B. Hosted provider и третий узел необязательны. Логическое разделение stores, TLS/RLS/CAS, visibility и изолированный restore сохраняются. Источник прежнего двухмашинного запуска — `USER_CONFIRMED`; это не подмена новых измерений или фактических outcomes отдельных тестов.

| Ticket | Pri / owner | Работа и конкретный результат | Зависимости | Acceptance/evidence |
|---|---|---|---|---|
| BB-071 | P1 TL | Матрица12критериев, metadata темы/подразделения/личного календаря и полный scope v1.1 | Нет | C0, REQ-COURSE-001,002; unknown значения явно отмечены |
| BB-072 | P1 TL | Class/sequence UML, data dictionaries и UI prototype/rationale для полного состава | BB-071,014,021 | REQ-COURSE-008..010, актуальные diagrams и объяснение |
| BB-073 | P1 BE | JobDraft/reservations/receipts/audit migrations, backfill и общий JobCreated transaction helper | BB-021,072 | REQ-APP-001,003,005,014; T-APP-001,003,005 |
| BB-074 | P1 BE | Private CRUD API, granular jobGrants, revision/idempotency/quota, trusted BFF actor | BB-073,049 | REQ-APP-002,004,008,010,013; T-APP-002,004,008,009,012 |
| BB-075 | P1 BE | Publish атомарно связывает draft/business/outbox/lane/receipt; crash/delete/publish races | BB-074,022 | REQ-APP-006,007,009,017,018; T-APP-006,007,008 |
| BB-076 | P1 FE | Jobs/new/detail CRUD и публикация, самостоятельный Users onboarding, local status UI | BB-075,050,051 | REQ-APP-002,011,015,016; T-APP-002,009,010 |
| BB-077 | P1 CH | Квалифицировать настоящую общую PostgreSQL на сервере A либо у hosted provider, отдельные schema/roles, TLS и migrations | BB-071,014 | REQ-CLOUD-001..005; реальные persistence/RLS и доступ клиента B через BFF, Supabase необязателен; mock и один test host не подменяют двухмашинную топологию |
| BB-078 | P1 BE | Cloud repositories/views/notes/profile, context/RLS, CAS, quota locks, sanitized receipts | BB-077,049 | REQ-CLOUD-002,004..007,010..012; T-CLOUD-002,004..007,010 |
| BB-079 | P1 BE | Owner provisioning и local/cloud partial-failure recovery без distributed ACID | BB-078,074 | REQ-CLOUD-014, T-CLOUD-011; session revoke и grants |
| BB-080 | P1 FE | Workspace/profile/shared views/notes UI, second-device refresh и conflict/outage states | BB-078,079,050 | REQ-CLOUD-008,009,016,018; T-CLOUD-007..009 |
| BB-081 | P1 QA | Полная APP/CLOUD security/fault/functional campaign с фактическими artifacts | BB-075,076,080,057 | T-APP-001..012, T-CLOUD-001..012; traceability PASS/FAIL/BLOCKED |
| BB-082 | P1 CH | Course-demo HTTPS, remote backup/restore, credentials rotation и RB-13/RB-14 | BB-077,080,056 | REQ-CLOUD-013,015..017; restore/health/2device evidence |
| BB-083 | P1 TL | Отчёт: введение/аналоги/проектирование/результаты/заключение, bibliography map | BB-072,066 | REQ-COURSE-006..010,015,016; T-COURSE-002..004,006,007 |
| BB-084 | P1 FE | Полная actual userguide,45SC plan, local/cloud CRUD, code excerpts фактического release | BB-076,080,081,082,052 | REQ-COURSE-011..014,017; SC-045 только если AI внедрён |
| BB-085 | P1 TL | Собрать официальный отчёт DOCX/PDF,autoTOC,format/styles,figure/table refs и render QA | BB-083,084 | REQ-COURSE-003..005,018; T-COURSE-001,005,007 |
| BB-086 | P1 TL | Презентация,live script,ответы,optional video,репетиция на frozen release | BB-085,081,066 | REQ-COURSE-019,020; T-COURSE-012, C4 |
| BB-087 | P1 QA | Сверить C1–C4 и всю расширенную traceability; сформировать учебный submission candidate | BB-081,082,085,086,068 | Все12базовых критериев имеют доказательства готовности; C5 ещё не выдуман |
| BB-088 | P1 TL | Зафиксировать фактическую подачу/защиту/замечания и выполнить оставшиеся разрешённые исправления | BB-070,087 | C5; подтверждения внешних действий, оценка только фактическая |

## 9. P2 — отдельная будущая работа

| Ticket | Идея | Условие начала |
|---|---|---|
| BB-201 | BAM/ERC-8180 adapter | Пин стандарта/commit, mapping подписи/nonce/codec и conformance suite |
| BB-202 | Multi-blob / multi-app / shared segments | R1 доказал пользу; новый codec/version и packing/fee benchmarks |
| BB-203 | ERC-1271/BLS/aggregate signatures | Threat model, совместимый domain и измеренная экономическая причина |
| BB-204 | Динамическая rotation/grant governance | Формальная семантика revocation, epochs, historical authorization |
| BB-205 | Несколько publisher EOA и active-active | Durable ownership/nonce/account budget/fairness redesign |
| BB-206 | Шифрование или ZK workload proof | Явный privacy/verification use case и отдельные security/crypto review |
| BB-207 | Production SaaS/multi-chain | Отдельный scope, tenant isolation, operational SLA и расходы |
| BB-208 | Внешние idempotent effect adapters | Downstream contract/recovery tests, не универсальное обещание exactly-once |
| BB-209 | Optional trained AI analyst для benchmark агрегатов | Отдельный model/API contract, grounding/security/cost tests и actual input/output UI; не EWMA и не обязательный base100 |

## 10. Шаблон issue

```markdown
# BB-xxx: конкретное поведение
Приоритет: P0/P1/P2
Этап и owner:
Требования: REQ-...
Зависимости: BB-...

## Зачем
Какой наблюдаемый дефект/необходимость закрывается.

## Контракт
Входы, выходы, типы, состояния, ошибки, пределы, authorization.

## Изменения
Модули, DB transaction/migration, config version impact.

## Приемка
Given/When/Then, T-IDs, exact fixtures и artifact evidence.

## Отказы и восстановление
Повтор, crash, timeout, race, rollback/reconcile.

## Завершение
Review, тесты, документация, traceability, known limitations.
```


---

<a id="chapter-21"></a>

# 19. Реестр архитектурных решений

*Модульный источник: [docs/19_ADR.md](docs/19_ADR.md).*


Статус всех решений ADR-001..016 — **принято для ТЗ R1**. Это не утверждение о готовом implementation. Изменение решения требует нового ADR, анализа совместимости и обновления требований/тестов. Последние строки выделяют конкретные параметры, которые должны быть заполнены по результату реального M0, а не выдуманы заранее.

## ADR-001. Один явный прикладной профиль BB-1

Контекст: ERC-8180/BAM уже покрывают значительную часть транспортной идеи, но разные версии подписи, identity и nonce нельзя неявно смешать. Решение: минимальный независимый BB-1 с полностью заданным ABI и EIP-712; BAM используется как prior art и comparator. Следствие: нет wire compatibility claim; будущий adapter проходит отдельную qualification. Альтернатива полной зависимости от BAM увеличивает риск несовпадения версии/семантики и отвлекает от исследования scheduler.

## ADR-002. Stable eventId как typed signing digest

Событие должно сохраняться при batch/tx/transport/fallback change. Решение: eventId зависит от domain и подписанного содержимого, signature не входит. Следствие: разные валидные подписи одного digest — duplicate; другой chain/registry — новая identity. Защита повторов задается приложением. Hash JSON и txHash как business key исключены.

## ADR-003. Per-producer per-stream epoch lane

Порядок нужен для восстановления одной последовательности, но total order между независимыми producer дорог и не соответствует задаче. Решение: lane из domain/app/producer/epoch/stream, sequence+previousEventId. Следствие: reader хранит late predecessors и conflicts; topic не дает единого глобального nonce. Fairness агрегируется по producer, чтобы множество stream не давало дополнительных квот.

## ADR-004. Общий canonical ABI для blob и calldata

Решение: один batch codec, никаких compression/segmentation в R1; blob добавляет только длину и31-byte framing. Следствие: единый verifier и сопоставимые benchmark bytes, но заметный ABI overhead. Это инженерный компромисс прототипа; переход на компактный binary codec — новая версия с измеренной причиной.

## ADR-005. Один registry, один appId/batch, один blob/tx

Решение уменьшает состояние и варианты packing. Permissionless registry не становится бизнес-реестром. Следствие: multi-app sharing и subblob segments не входят в новизну R1; limits уменьшают throughput, зато формальная проверка simpler. Internal-call extraction не реализуется: supported shape прямой tx to Registry.

## ADR-006. EOA ECDSA и fixed manifest

Решение: строгая low-s65byte signature и versioned allowed producers/epochs/schemas. Следствие: on-chain registry открыт, но local delivery авторизована; live rotation/ERC-1271/BLS — P2. При компрометации ключа невозможно стереть уже подписанные bytes; incident переводит lane в disputed/blocked и сохраняет историю.

## ADR-007. Полный blob verify без произвольного app-root proof

Решение: восстановить полный blob, проверить KZG/versioned hash, затем decode и signatures. Корень Merkle внутри blob сам по себе не доказывает, что body соответствует корню; связывание должно быть проверено. R1 не обещает дешевую on-chain verification одного message и не использует ложный proof shortcut.

## ADR-008. Trusted canonicality и finalized default

Решение: собственный EL+CL или явно указанный trusted RPC; FINALIZED отдельно от data validity/availability. Несколько RPC повышают операционную проверяемость, но не являются light-client consensus proof. Consumer effect только finalized; conflict finalized ancestry вызывает HALT. Следствие: задержка finality видима и не смешивается с dispatch SLO.

## ADR-009. Независимый reader и недоверенный archive

Решение: read isolation на уровне DB permissions, восстановление из chain+archive, repeated verification. Archive immutable content-addressed; retention не равна сетевому retention. Следствие: можно проверить независимость, но потеря всех bytes остается реальной потерей доступности. UI не заменяет UNAVAILABLE статусом INVALID.

## ADR-010. Durable outbox/inbox, ограниченная exactly-once семантика

Решение: producer business+outbox atomic; consumer inbox+business+cursor atomic; ACK позже. Следствие: доставка at-least-once, локальный эффект once; внешний HTTP требует downstream idempotency. DLQ не разрешает пропуск sequence, поэтому poison event останавливает конкретную lane до исправления.

## ADR-011. Signed attempts immutable и один unresolved nonce family

Решение: сохранить raw bytes до send, UNKNOWN reconcile, fee-only replacement, один unresolved account nonce/EOA до inclusion. Следствие: более простой crash model и меньший throughput ceiling; отсутствие tx в mempool не доказывает отмену. DB leases не отзывают подпись.

## ADR-012. Deadline-aware EDF плюс normal reservation и weighted DRR

Решение: deadline по durable acceptedAt; urgent prefix EDF; normal20% reserve; DRR encoded marginal bytes/producer; urgent token buckets. Следствие: нет абсолютной fairness гарантии при произвольном urgent flood/недоступности сети. Weighted fairness оценивается в определенных workload условиях, service credit и monetary costs раздельны.

## ADR-013. Ограниченный causal predictor

Решение: EWMA current/past fees/arrivals, horizon≤5s, wait≤1s, gain threshold5%, guard deadlines и global earliest head. Следствие: алгоритм прост для воспроизведения и ablation, не утверждает оптимальности. Waiting без свежей canonical quote запрещен. Лучший baseline выбирается без future leakage.

## ADR-014. PostgreSQL и SQLite по границам ownership

Решение: отдельные schemas/roles publisher/reader/control; SQLite WAL/FULL в demo producers/consumers. Uint64/wei не проходят через float/signed64. Следствие: локальная durability ясна, shared PostgreSQL instance остается общей зоной отказа и не называется независимым хранилищем физически.

## ADR-015. Versioned control API и расширяемые UI разделы

Решение: сохранить Explorer, Scheduler Policy, Benchmark Lab и дополнить Jobs/Workspace/Users по24; BFF session/RBAC, optimistic revision/dry-run/audit. UI не редактирует signed data, не дает SKIP cursor или принудительное «verified». Следствие: больше состояний, но пользователь видит реальные причины задержки и ограничения результатов.

## ADR-016. Исследовательская приемка без обещанного процента экономии

Решение: compare strong baselines, held-out seeds/traces, paired uncertainty и paid failure costs. Negative result допустим. Следствие: качество работы определяется correctness и воспроизводимостью; маркетинговое «дешевле на X%» возможно только для подтвержденного cohort.

## Параметры, закрываемые M0

| Параметр | Метод выбора | Обязательный artifact | Если не определен |
|---|---|---|---|
| Конкретная сеть и chainId | Реальный send/retrieve обоих transports | Network capability manifest | M0 BLOCKED |
| Точные EL/CL/RPC и retrieval endpoints | Доступ к полному blob под active fork | Sanitized RPC evidence и adapter tests | Blob path BLOCKED |
| Node/pnpm/Solidity/Foundry/viem/KZG versions | Совместимая pinned сборка | Lockfiles, versions, digests | Build/release BLOCKED |
| Trusted setup file/source/checksum | Официальный backend + проверка digest | Supply-chain manifest | KZG init запрещен |
| Registry address и deployment start block | Реальный deploy и receipt | Deployment manifest | Write API не запускается |
| Fee/balance/budget caps test environment | Явная конфигурация владельца среды | Versioned budget policy | Broadcast запрещен |
| Producer keys и allowed manifest | Создание test-only identities | Public allowlist; secrets отдельно | Producer не авторизован |

Эти значения невозможно добросовестно заменить фиктивными production адресами в ТЗ. При этом алгоритмы, типы, API, инварианты и критерии выбора уже зафиксированы и не требуют дополнительного продуктового обсуждения для начала разработки.

## ADR-017. Mutable JobDraft до неизменяемой публикации

Решение: полный CRUD через UI над ключевой сущностью в SQLite producer; publish атомарно создаёт business/outbox/lane head/receipt и фиксирует PUBLISHED. После этого edit/delete запрещены. Причина: выполнить локальную прикладную задачу и учебныйCRUD без разрушения подписанной истории. Альтернатива DELETE events отвергнута как несовместимая с аудитом/восстановлением; отдельная DB для draft с distributed publish не нужна. Последствия: новый private HTTP interface, revisions/idempotency/quota, race/crash tests и userguide.

## ADR-018. Remote PostgreSQL только для совместных прикладных данных

Решение: hosted Supabase PostgreSQL за BFF/TLS/RLS, workspace/profile/views/notes. Local auth и core event data сохраняют ownership. Причина: meaningful cloud functionality и cross-device persistence. RPC/S3 не заменяют cloud DB; browser direct SQL и admin keys запрещены. Cloud outage не останавливает core pipeline. Последствия: отдельные provisioning/migrations/backups, lost-commit recovery, role/pool isolation и настоящая двухустройственная демонстрация.

## ADR-019. Полный R1 плюс отдельная учебная трассировка

Решение: исходные258REQ и8benchmark presets сохранены; добавить APP/CLOUD/COURSE, formal UML, отчёт/презентацию/защиту и AGENTS.md. Причина: критерии задают форму и доказательства полноценнойИС, а не заменяют исследовательскую цель минимумом. Инженерные gates G0–G8 и учебные C0–C5 имеют отдельные доказательства/статусы. Опциональный AI analyst остаётсяP2; EWMA не называется обученной моделью. Последствие: увеличенный план и честные estimates, не фиктивная готовность к ближайшей дате.


---

<a id="chapter-22"></a>

# 20. Источники, заимствования и границы утверждений

*Модульный источник: [docs/20_SOURCES.md](docs/20_SOURCES.md).*


Срез исследования и ТЗ: **28 ноября 2026 года**. Ссылки ведут к первичным стандартам, официальной документации, исходному коду и авторским публикациям. Параметры BB-1, API, defaults, NFR targets и алгоритм раздела05 — проектные решения настоящего ТЗ, а не цитаты из источников. Наличие документации библиотеки не доказывает совместимость конкретной версии с выбранным fork: это устанавливает M0.

## 1. Нормативная техническая основа

| Код | Источник | Что используется в ТЗ |
|---|---|---|
| S01 | [EIP-712: Typed structured data hashing and signing](https://eips.ethereum.org/EIPS/eip-712) | Domain/type hashing. Собственные Event/Checkpoint/lane/replay правила заданы BB-1 |
| S02 | [EIP-4844: Shard Blob Transactions](https://eips.ethereum.org/EIPS/eip-4844) | Blob size, commitment/versioned hash, blob transactions и газовая модель |
| S03 | [EIP-7594: PeerDAS](https://eips.ethereum.org/EIPS/eip-7594) | Data availability sampling, network/proof compatibility; причина проверять текущий wrapper |
| S04 | [Ethereum Consensus Specs: Fulu P2P](https://ethereum.github.io/consensus-specs/specs/fulu/p2p-interface/) | Data columns, retrieval/custody и ограниченная длительность обслуживания данных |
| S05 | [EIP-7623: Increase calldata cost](https://eips.ethereum.org/EIPS/eip-7623) | Необходимость fork-aware gas estimate и учета calldata floor |
| S06 | [EIP-7892: Blob Parameter Only Hardforks](https://eips.ethereum.org/EIPS/eip-7892) | Параметры blob не следует навечно вшивать по исторической сети |
| S07 | [Solidity Contract ABI Specification](https://docs.soliditylang.org/en/latest/abi-spec.html) | Правила ABI encoding; конкретный tuple BB-1 и strictness заданы в03 |
| S08 | [OpenZeppelin Cryptography API](https://docs.openzeppelin.com/contracts/5.x/api/utils/cryptography) | Проверенные ECDSA/EIP712 primitives; точная dependency version закрепляется на M0 |
| S09 | [Ethereum c-kzg-4844](https://github.com/ethereum/c-kzg-4844) | KZG implementation/backend и поддерживаемые операции; не обещание любого bindings combination |
| S10 | [Viem Blob Transactions](https://viem.sh/docs/guides/blob-transactions) | Reference transaction integration, которую нужно квалифицировать на выбранном fork |
| S11 | [Viem hashTypedData](https://viem.sh/docs/utilities/hashTypedData) и [encodeAbiParameters](https://viem.sh/docs/abi/encodeAbiParameters) | SDK typed digest и ABI tools; independent Solidity vectors обязательны |
| S12 | [Grandine PeerDAS documentation](https://docs.grandine.io/peerdas.html) | Пример client-specific retrieval/custody ограничений; не endorsement единственного клиента |

R1 сознательно не использует point-evaluation precompile как доказательство включения произвольного business record. Полная проверка bytes и application structure описана в03/04. Протокольное время хранения данных у узлов не заменяет проектный архив90days и declared recoverable range.

## 2. Близкие реализации и стандартизация

| Код | Источник | Значение и ограничение |
|---|---|---|
| S13 | [ERC-8180: Blob Authenticated Messaging](https://ercs.ethereum.org/ERCS/erc-8180) | Прямой prior art регистрации и проверки blob messages; нельзя объявлять базовую идею новым изобретением |
| S14 | [ERC-8179: Blob Space Segments](https://ercs.ethereum.org/ERCS/erc-8179) | Разделение blob пространства уже описано; BB-1 R1 не реализует сегментацию |
| S15 | [Wonderland BAM](https://github.com/defi-wonderland/bam) | Основной программный аналог: SDK/poster/reader, archive/backfill/reorg |
| S16 | [BAM default policy, pinned commit](https://github.com/defi-wonderland/bam/blob/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-poster/src/policy/default.ts) | Проверенный срез size/age/count/FIFO; BB-1 comparator адаптация, не запуск официального BAM |
| S17 | [BAM poster README, тот же commit](https://github.com/defi-wonderland/bam/blob/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-poster/README.md) и [SDK sources](https://github.com/defi-wonderland/bam/tree/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-sdk/src) | Packing/operational boundaries и различия подписей/nonce; не заявляется BB-1 wire compatibility |
| S18 | [Optimism: Configure the batcher](https://docs.optimism.io/chain-operators/guides/configuration/batcher) | Режим выбора blob/calldata уже существует; B4 не эмулирует всю OP Stack |
| S19 | [Blobscan](https://github.com/Blobscan/blobscan) | Существующий индексатор/explorer blob data; собственный Explorer — инженерная часть |
| S20 | [Waku protocols](https://docs.waku.org/learn/concepts/protocols) и [Ceramic protocol](https://developers.ceramic.network/docs/introduction/protocol-overview) | Более широкий контекст обмена/истории событий; архитектурные модели не тождественны BB-1 |

Код BAM изучался выборочно на commit `75f45d8e49316a308fc4bff9c307837b9acf72c0`. Подготовка концепции и настоящего ТЗ не включала запуск его test suite или проверку production reliability. Публичный статус проектов может меняться; реализация фиксирует проверенный commit и лицензию до заимствования кода.

## 3. Исследовательские работы

| Код | Публикация | Учитываемый результат |
|---|---|---|
| S21 | [Mamageishvili, Felten — Efficient Rollup Batch Posting Strategy on Base Layer](https://arxiv.org/abs/2212.10337) | Стоимость отправки и ожидание уже имеют формальные модели |
| S22 | [Crapis, Felten, Mamageishvili — EIP-4844 Economics and Rollup Strategies](https://arxiv.org/abs/2310.01155) | Экономика blob, выбор транспорта и совместная публикация |
| S23 | [Blob Aggregation: Step Towards More Efficient Blobs](https://ethresear.ch/t/blob-aggregation-step-towards-more-efficient-blobs/21624) | Подписанные части, deadlines, независимые агрегаторы и fallback ранее предложены |
| S24 | [Saif, Migliorini, Spoto — Adaptive Multi-Factor Scoring in Shared Blob](https://www.researchgate.net/publication/389905456_Adaptive_Multi-Factor_Scoring_in_Shared_Blob_for_Improving_Data_Availability_in_Layer_2_Blockchains), [DOI](https://doi.org/10.1109/ICBC64466.2025.11114451) | Близкий scoring/fairness подход AMFS; используется авторский текст, comparator явно адаптирован |
| S25 | [Wang, Crapis, Moallemi — Combined Transaction Posting and Pricing](https://arxiv.org/abs/2505.19556) | Пороговые price/queue решения также не являются новой идеей сами по себе |
| S26 | [Shreedhar, Varghese — Efficient Fair Queueing using Deficit Round Robin](https://repository.library.washu.edu/cse_research/339/) | Источник DRR; producer aggregation, reserve и attempt ledger — конкретизация BB-1 |

ТЗ не переносит численные выигрыши из чужих статей на BlobBus. AMFS/BAM comparators используют общий codec, admission и resources BB-1 с явно описанным mapping. Результаты адаптации нельзя называть независимым воспроизведением оригинальной статьи/продукта без полного совпадения методики.

## 4. Доставка, безопасность и эксплуатация

| Код | Источник | Использование |
|---|---|---|
| S27 | [Apache Kafka: Design / Delivery semantics](https://kafka.apache.org/41/design/design/) | Разграничение delivery и application side effects |
| S28 | [Transactional Outbox pattern](https://microservices.io/patterns/data/transactional-outbox.html) | Атомарный outbox и необходимость идемпотентного consumer |
| S29 | [RFC9162: Certificate Transparency v2](https://www.rfc-editor.org/rfc/rfc9162.html) | Контекст inclusion/consistency; BB-1 не объявляется реализацией CT |
| S30 | [OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) и [CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) | BFF session, cookies, CSRF, секреты |
| S31 | [W3C WCAG2.2](https://www.w3.org/TR/WCAG22/) | Accessibility критерии интерфейса |
| S32 | [Docker Compose startup order](https://docs.docker.com/compose/how-tos/startup-order/) | Health/readiness dependencies вместо «container started» |
| S33 | [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use) | Минимальные permissions, pinned actions, safe PR workflows |
| S34 | [Prometheus metric naming](https://prometheus.io/docs/practices/naming/) | Units, counters и bounded cardinality |
| S35 | [PostgreSQL continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html) | Base backup/WAL и restore; конкретный DR profile проверяется учением |
| S36 | [SQLite WAL](https://sqlite.org/wal.html) и [Online Backup API](https://sqlite.org/backup.html) | Durability и согласованные локальные backups |

## 5. Как пользоваться источниками при реализации

При M0 записать commit/version, URL и дату проверки критических зависимостей. Сохранить локальные license notices/SBOM, не копировать код без проверки лицензии. Если внешняя документация изменилась, применить qualification gate; внешний README не меняет молча BB-1 wire contract. Для научной работы отделять три вида утверждений: установленный prior art, собственное проектное решение, результат собственных измерений. Последний появляется только после выполнения benchmark/test campaign.

В этом архиве нет результатов реализации и нет заранее подтвержденной экономии. Приведенные формулы и тестовые ожидания задают то, что предстоит проверить; они не заменяют экспериментальные evidence packages.

## 6. Критерии курсовой и дополнительные первичные источники

| Код | Источник и дата проверки | Использование |
|---|---|---|
| COURSE-2026 | Предоставленный заказчиком PDF «Критерии выполнения и защиты курсовой работы», ГУАП, дисциплина «Проектирование информационных систем», преподаватель Мирошниченко Н.И., Санкт-Петербург2026;25страниц; проверен28.11.2026 | с.4–6 контекст/тема;7 UML;8 дизайн/экраны/localCRUD;9cloud/optionalAI;10–14структураотчёта;15–17оформление;18–19защита;20–21баллы |
| S37 | [ГУАП: нормативная документация для учебного процесса](https://guap.ru/c/regdocs/docs/uch), проверено28.11.2026 | Официальные бланки по подразделениям, правила оформления и ссылка на библиографический стандарт; выбор бланка по фактическому институту |
| S38 | [Supabase: Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres) и [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security), проверено28.11.2026 | Возможности remote SQL connections/TLS и принцип RLS; конкретные роли, гранты, limits и модель BFF в24 — наши проектные решения |
| S39 | [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) и [SSL Support](https://www.postgresql.org/docs/current/libpq-ssl.html), проверено28.11.2026 | Default-deny, owner/BYPASSRLS границы, verification сервера; версию фактической remote PG фиксирует deployment qualification |

SHA-256 точных bytes входного COURSE-2026: `5f1d91f929ec4462a6290321c0689f52f252ecf2dc44aa309c84229be17b9894`. Имя входного файла: `Критериивыполненияизащитыкурсовойработы.pdf`. В архиве MD сохранены требования/ссылки на страницы и матрица; оригинальный PDF остаётся предоставленным исходником. Этот источник не является публичной веб-страницей, его не следует цитировать как произвольный найденный в интернете учебный стандарт.

Официальный основной бланк: [kurs.docx](https://fs.guap.ru/regdocs/2023/uch/titl/kurs.docx); вариант института8: [kurs_8.docx](https://fs.guap.ru/regdocs/2023/uch/titl/kurs_8.docx). Ссылки подтверждены на официальной странице S37; соответствие конкретному подразделению и заполнение реквизитов проверяются при подготовке фактического отчёта. Не заменять бланк собственной похожей обложкой. Веб-страница S37 доступна и прочитана; двоичные DOCX на этой стадии не использовались для заполнения отчёта.

В учебном отчёте инженерные IDs S01–S39/COURSE-2026 служат рабочей картой. Финальная нумерация источников формируется по первому упоминанию в тексте по требованиям COURSE-2026, с.13,16; `reference-map` сохраняет соответствие. Наличие сохранённой ссылки не означает выполненную интеграцию, проверенную производительность или полученные учебные баллы.


---

<a id="chapter-23"></a>

# 21. Матрица трассируемости

*Модульный источник: [docs/21_TRACEABILITY.md](docs/21_TRACEABILITY.md).*


Строки этой матрицы задают план проверок. Фактические результаты отдельных прогонов собраны в [каталоге испытаний](infra/evidence) и [учебных материалах](coursework/evidence). Данная матрица связывает 314 нормативных требований с разработкой и стартовым набором проверок. Исходные формулировки и приоритет находятся в профильной главе; здесь они не переопределяются.

Test IDs ведут к [основному каталогу](docs/12_TEST_STRATEGY.md) и [учебным проверкам](docs/22_COURSEWORK_ALIGNMENT.md); вместе 137 сценариев; задачи — к [backlog](docs/18_BACKLOG.md); gates — к [приемке](docs/16_ACCEPTANCE.md). Для составных требований реализатор добавляет именные assertions ко всем частям метода проверки. Тест общего сценария не заменяет review, нагрузочное измерение или runbook drill, прямо требуемые нормой. Строки с ручным методом должны получить протокол шагов, наблюдения, reviewer и evidence digest.

После реализации каждой строке добавляются implementation path/commit, run ID, evidence URI+SHA256, фактический PASS/BLOCKED/FAIL и defect reference. Ни один статус не повышается автоматически от наличия файла теста или процента coverage. P2 tickets не закрывают обязательные P0/P1 требования.

## CORE: 7 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-CORE-001](docs/00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Чистое развертывание и сценарий end-to-end |
| [REQ-CORE-002](docs/00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Review README, ABI, SDK и compatibility matrix |
| [REQ-CORE-003](docs/00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Восстановление с пустой БД в отдельном окружении |
| [REQ-CORE-004](docs/00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Проверка UI, документации и demo |
| [REQ-CORE-005](docs/00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Матрица трассируемости и приемочный отчет |
| [REQ-CORE-006](docs/00_SCOPE.md) | P1 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Повтор эксперимента независимым запуском |
| [REQ-CORE-007](docs/00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Review релизных материалов |

## ARCH: 10 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-ARCH-001](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Dependency check и unit tests |
| [REQ-ARCH-002](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Independent recovery test |
| [REQ-ARCH-003](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Crash/restart и lost notification |
| [REQ-ARCH-004](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Permissions integration test |
| [REQ-ARCH-005](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Подмена, truncated upload, repeated PUT |
| [REQ-ARCH-006](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Артефакт этапа M0 |
| [REQ-ARCH-007](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Architectural review и import rules |
| [REQ-ARCH-008](docs/02_ARCHITECTURE.md) | P1 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Commit/module identity в run manifest |
| [REQ-ARCH-009](docs/02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Recovery tests и DB review |
| [REQ-ARCH-010](docs/02_ARCHITECTURE.md) | P1 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Restore выбранного declared range |

## NFR: 8 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-NFR-001](docs/02_ARCHITECTURE.md) | P1 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-001 | G6; Нагрузочный отчет с observed acceptance/refusals |
| [REQ-NFR-002](docs/02_ARCHITECTURE.md) | P1 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-002 | G6; Profiling, query plans, memory trace |
| [REQ-NFR-003](docs/02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-003 | G2 / G3; повтор G6; Controlled crash test |
| [REQ-NFR-004](docs/02_ARCHITECTURE.md) | P1 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-004 | G6; Полный restore drill с журналом |
| [REQ-NFR-005](docs/02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-API-005 | G1 / G2; Static review и boundary tests |
| [REQ-NFR-006](docs/02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-CHAIN-008, T-CHAIN-009 | G0; Lockfiles, SBOM, deployment manifest |
| [REQ-NFR-007](docs/02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-PROTO-018, T-REL-010 | G1 / G3; Poison event и mixed batch test |
| [REQ-NFR-008](docs/02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-UI-001 | G4; Contract/UI integration tests |

## PROTO: 14 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-PROTO-001](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-001 | G1; Cross-language golden vectors |
| [REQ-PROTO-002](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-003 | G1; Positive/negative signature tests |
| [REQ-PROTO-003](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-008, T-PROTO-021 | G1; Fuzz offsets, padding, lengths, trailing bytes |
| [REQ-PROTO-004](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-007, T-PROTO-009 | G1; Roundtrip и boundary fixtures |
| [REQ-PROTO-005](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-CHAIN-001, T-CHAIN-005, T-REL-013 | G1; Подмены каждого уровня |
| [REQ-PROTO-006](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-014 | G1; Sequence3→1→2 и recovery |
| [REQ-PROTO-007](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-004, T-PROTO-012 | G1; Cross-batch/cross-transport duplicate |
| [REQ-PROTO-008](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-013, T-PROTO-019, T-SEC-009 | G1; Double signature и incompatible predecessor |
| [REQ-PROTO-009](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-010, T-PROTO-018, T-PROTO-021 | G1; Mixed batch test |
| [REQ-PROTO-010](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-020, T-SEC-002 | G1; Manifest tamper и schema revision tests |
| [REQ-PROTO-011](docs/03_PROTOCOL.md) | P1 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-015, T-PROTO-016, T-PROTO-017 | G1; Missing prefix, old compatible checkpoint, conflict |
| [REQ-PROTO-012](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-004 | G1; Publisher timeout + direct publish + duplicate |
| [REQ-PROTO-013](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-CHAIN-011 | G1; Internal call negative integration test |
| [REQ-PROTO-014](docs/03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-API-005 | G1; 2^53, 2^64−1, overflow, leading zeros |

## CHAIN: 12 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-CHAIN-001](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-001, T-CHAIN-002, T-CHAIN-003 | G1 / G3; Solidity review, ABI diff, Foundry tests |
| [REQ-CHAIN-002](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-001, T-CHAIN-002 | G1 / G3; Zero/one/two blobs и metadata edge cases |
| [REQ-CHAIN-003](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-003 | G1 / G3; Измененный input/hash/length |
| [REQ-CHAIN-004](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-PROTO-015, T-PROTO-017 | G1 / G3; SDK/Solidity digest equality, invalid signer |
| [REQ-CHAIN-005](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-009 | G1 / G3; Fresh deployment и startup mismatch tests |
| [REQ-CHAIN-006](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-001, T-CHAIN-008 | G1 / G3; M0 capability gate + R1 end-to-end |
| [REQ-CHAIN-007](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-004, T-CHAIN-005 | G1 / G3; Подмена canonicality и source data |
| [REQ-CHAIN-008](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-006, T-CHAIN-007 | G1 / G3; Reorg и finality alarm tests |
| [REQ-CHAIN-009](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-010, T-SCH-009 | G1 / G3; Calldata/blob/revert accounting |
| [REQ-CHAIN-010](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-009 | G1 / G3; Clean build и bytecode compare |
| [REQ-CHAIN-011](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-009 | G1 / G3; Capability mismatch tests |
| [REQ-CHAIN-012](docs/04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-REL-012, T-REL-013 | G1 / G3; Corrupt archive и false proof tests |

## SCH: 16 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-SCH-001](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-001 | G2 / G7; Fake producer clock, policy update |
| [REQ-SCH-002](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-002, T-PROTO-011 | G2 / G7; Interleaved lanes и urgent descendant |
| [REQ-SCH-003](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-007 | G2 / G7; Boundary sizes, uneven payload |
| [REQ-SCH-004](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-003 | G2 / G7; Stream-sybil workload |
| [REQ-SCH-005](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-004, T-SCH-013 | G2 / G7; Saturated urgent/normal workload |
| [REQ-SCH-006](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-005 | G2 / G7; Flood, duplicate и exhausted tokens |
| [REQ-SCH-007](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-014, T-SCH-011 | G2 / G7; Replay без доступа к future trace |
| [REQ-SCH-008](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-CHAIN-010, T-SCH-009 | G2 / G7; Crossover prices, infeasible calldata |
| [REQ-SCH-009](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-009, T-SCH-010 | G2 / G7; Accounting replay |
| [REQ-SCH-010](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-008, T-REL-017 | G2 / G7; Timeout/fee bump/revert fault tests |
| [REQ-SCH-011](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-NFR-002, T-SCH-013 | G2 / G7; 100000 queue profile и starvation check |
| [REQ-SCH-012](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-UI-001 | G2 / G7; Metrics/UI/docs review |
| [REQ-SCH-013](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-011 | G2 / G7; Benchmark manifest diff |
| [REQ-SCH-014](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-006 | G2 / G7; RPC/head staleness injection |
| [REQ-SCH-015](docs/05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-REL-005 | G2 / G7; Replacement payload tamper |
| [REQ-SCH-016](docs/05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-NFR-005 | G2 / G7; Перегрузка/нехватка бюджета |

## REL: 16 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-REL-001](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-001 | G2 / G3 / G5; Crash до/после commit/sign |
| [REQ-REL-002](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-002, T-API-001 | G2 / G3 / G5; Response loss и concurrent duplicate |
| [REQ-REL-003](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-003 | G2 / G3 / G5; Crash на каждой границе отправки |
| [REQ-REL-004](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-004, T-REL-006 | G2 / G3 / G5; Lost response, чужой tx nonce |
| [REQ-REL-005](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-005 | G2 / G3 / G5; Tampered replacement и late original inclusion |
| [REQ-REL-006](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-PROTO-004 | G2 / G3 / G5; Late publisher + producer fallback |
| [REQ-REL-007](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-DATA-003 | G2 / G3 / G5; Async retrieval и restart |
| [REQ-REL-008](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-008 | G2 / G3 / G5; Commit/ACK fault injection |
| [REQ-REL-009](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-CHAIN-004, T-CHAIN-006 | G2 / G3 / G5; Included preview, unavailable data |
| [REQ-REL-010](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-009, T-REL-010 | G2 / G3 / G5; Poison event, replay, slow consumer |
| [REQ-REL-011](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-CHAIN-006, T-CHAIN-007, T-REL-017 | G2 / G3 / G5; Controlled reorg/finality contradiction |
| [REQ-REL-012](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-012, T-REL-013, T-REL-014, T-REL-015 | G2 / G3 / G5; Independent restore и missing archive |
| [REQ-REL-013](docs/06_DELIVERY_AND_RECOVERY.md) | P1 | BE/CH; BB-021–030, BB-031–041 | T-PROTO-016, T-PROTO-017 | G2 / G3 / G5; False bound, compatible old checkpoint |
| [REQ-REL-014](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-011 | G2 / G3 / G5; Commit/send ambiguity scenario |
| [REQ-REL-015](docs/06_DELIVERY_AND_RECOVERY.md) | P1 | BE/CH; BB-021–030, BB-031–041 | T-DATA-006 | G2 / G3 / G5; Stale backup + later mined tx |
| [REQ-REL-016](docs/06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-DATA-005, T-REL-017 | G2 / G3 / G5; Retention/audit review |

## DATA: 24 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-DATA-001](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-004, T-REL-015 | G2 / G5; Проверка grants и успешный reader rebuild без publisher DB |
| [REQ-DATA-002](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-API-005 | G2 / G5; Round-trip 0, 2^53±1, 2^63, 2^64−1, 2^256−1 |
| [REQ-DATA-003](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-PROTO-012 | G2 / G5; Два signature одного digest дают один event, две evidence |
| [REQ-DATA-004](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-002, T-PROTO-013 | G2 / G5; Конкурентный intake/reader ingest конфликтующих records |
| [REQ-DATA-005](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-SEC-009 | G2 / G5; Invalid signature/domain/epoch negative cases |
| [REQ-DATA-006](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-002, T-DATA-001 | G2 / G5; Crash на каждой границе транзакции; duplicate concurrency |
| [REQ-DATA-007](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-API-003 | G2 / G5; Проверка committed evidence после ответа409 |
| [REQ-DATA-008](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-SCH-008, T-REL-003 | G2 / G5; Concurrent schedulers, invariant SQL queries |
| [REQ-DATA-009](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-003 | G2 / G5; Kill-before/after-sign/send fault injection |
| [REQ-DATA-010](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-007, T-REL-006 | G2 / G5; Lease takeover и old worker race |
| [REQ-DATA-011](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-004, T-REL-005 | G2 / G5; Timeout/replacement/restart fixtures |
| [REQ-DATA-012](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-UI-001 | G2 / G5; Проверка схемы/API и комбинаций state fixtures |
| [REQ-DATA-013](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-PROTO-004, T-CHAIN-006 | G2 / G5; Reorg и повторная публикация одного event |
| [REQ-DATA-014](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-003 | G2 / G5; Restart после частичного scan/fetch |
| [REQ-DATA-015](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-CHAIN-007 | G2 / G5; Finalized ancestry mismatch fixture |
| [REQ-DATA-016](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-001 | G2 / G5; Process crash и replay business command |
| [REQ-DATA-017](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-008 | G2 / G5; Duplicate, crash-before-commit, crash-before-ACK |
| [REQ-DATA-018](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-009 | G2 / G5; Concurrent pollers, stale token, out-of-order ACK |
| [REQ-DATA-019](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-010 | G2 / G5; Десять failures, replay, recovery |
| [REQ-DATA-020](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-016 | G2 / G5; Проверка runtime configuration и crash recovery |
| [REQ-DATA-021](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-005 | G2 / G5; Review retention jobs и destructive migrations |
| [REQ-DATA-022](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-012, T-REL-013 | G2 / G5; Corrupt archive, incomplete upload, retention test |
| [REQ-DATA-023](docs/07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-005 | G2 / G5; Upgrade fresh/previous fixture, downgrade gate |
| [REQ-DATA-024](docs/07_DATA_MODEL.md) | P1 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-006 | G2 / G5; Отдельное DR-учение по [14_DEVOPS](docs/14_DEVOPS.md) |

## API: 24 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-API-001](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-005 | G2 / G4; Generated schema/SDK round-trip boundary fixtures |
| [REQ-API-002](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-006, T-API-007 | G2 / G4; Negative API fuzz/contract cases |
| [REQ-API-003](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-002, T-SEC-004 | G2 / G4; Scope/domain/signature matrix |
| [REQ-API-004](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-001, T-REL-002 | G2 / G4; Concurrent duplicates и connection loss при commit |
| [REQ-API-005](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-002 | G2 / G4; Missing/correct/mismatched keys |
| [REQ-API-006](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-003, T-API-004, T-API-007 | G2 / G4; Контракт каждого error row |
| [REQ-API-007](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-UI-001 | G2 / G4; Составные status fixtures и отсутствие ложного verified |
| [REQ-API-008](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-008 | G2 / G4; Concurrent updates, expiration, tampering, scope change |
| [REQ-API-009](docs/08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-008 | G2 / G4; >100000 matching rows и истечение TTL |
| [REQ-API-010](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-REL-009, T-PROTO-014 | G2 / G4; Concurrent clients, missing predecessor, invalid record |
| [REQ-API-011](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-REL-008, T-REL-009 | G2 / G4; Lost ACK, expired lease, повтор принятого ACK |
| [REQ-API-012](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-REL-010 | G2 / G4; Десять retries, replay generation, blocked next event |
| [REQ-API-013](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-009 | G2 / G4; Overflow1000, slow client, unknown Last-Event-ID |
| [REQ-API-014](docs/08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-PROTO-015 | G2 / G4; Event signature непригодна для checkpoint и наоборот |
| [REQ-API-015](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-UI-005 | G2 / G4; Timeout lookup и duplicate mutation |
| [REQ-API-016](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-004 | G2 / G4; Viewer→owner escalation negative tests |
| [REQ-API-017](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SCH-001, T-UI-005 | G2 / G4; Old/new event policy receipts; forbidden field update |
| [REQ-API-018](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-010 | G2 / G4; Secret canaries и response/log review |
| [REQ-API-019](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-005, T-API-006 | G2 / G4; OpenAPI drift gate и contract suite |
| [REQ-API-020](docs/08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-NFR-003 | G2 / G4; DB/RPC/HALT failure matrix |
| [REQ-API-021](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-007 | G2 / G4; Session fixation, timeout, role change и CSRF E2E |
| [REQ-API-022](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-004, T-API-010 | G2 / G4; Lost issuance response, revoke/reissue, last owner guard |
| [REQ-API-023](docs/08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-UI-005, T-SCH-010 | G2 / G4; Concurrent edit, immutable validated version, budget-blocked flush |
| [REQ-API-024](docs/08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-004, T-UI-004 | G2 / G4; Scoped download, sanitized export, stopped/unresolved run |

## SDK: 22 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-SDK-001](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-001, T-PROTO-009 | G1 / G2 / G3; Dependency graph и shared golden vectors |
| [REQ-SDK-002](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-API-005, T-API-006 | G1 / G2 / G3; Drift check, unknown-field/uint64 fixtures |
| [REQ-SDK-003](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-001, T-PROTO-002 | G1 / G2 / G3; Wrong-domain/wrong-signing-method negative vectors |
| [REQ-SDK-004](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-008, T-PROTO-021 | G1 / G2 / G3; Malformed offset/length/trailing data fuzz |
| [REQ-SDK-005](docs/09_SERVICES_AND_SDK.md) | P1 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-NFR-002 | G1 / G2 / G3; Instrumented100000-row tick run |
| [REQ-SDK-006](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-SCH-004, T-SCH-008 | G1 / G2 / G3; Reservation/conservation/rollback fixtures |
| [REQ-SDK-007](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-003 | G1 / G2 / G3; Dependency/API review, crash fault test |
| [REQ-SDK-008](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-005, T-REL-017 | G1 / G2 / G3; Concurrent sender/replacement/reorg test |
| [REQ-SDK-009](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-004, T-REL-006 | G1 / G2 / G3; RPC timeout, old hash included, nonce consumed unknown |
| [REQ-SDK-010](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-015, T-DATA-004 | G1 / G2 / G3; Fresh reader recovery с network DB isolation |
| [REQ-SDK-011](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-001 | G1 / G2 / G3; Demo process crash на границах commit |
| [REQ-SDK-012](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-004, T-API-001 | G1 / G2 / G3; Captured HTTP bodies при500/429/timeout |
| [REQ-SDK-013](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-009 | G1 / G2 / G3; Deterministic clock/RNG tests |
| [REQ-SDK-014](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-004 | G1 / G2 / G3; Dual-publication single local effect fixture |
| [REQ-SDK-015](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-003, T-CHAIN-010 | G1 / G2 / G3; Restart после sign/send и gas-cap failure |
| [REQ-SDK-016](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-008 | G1 / G2 / G3; External transaction misuse example + integration crashes |
| [REQ-SDK-017](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-008, T-DATA-003 | G1 / G2 / G3; Lost ACK, redelivery, conflicting position |
| [REQ-SDK-018](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-CHAIN-007 | G1 / G2 / G3; API/docs review trust boundary |
| [REQ-SDK-019](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-003, T-REL-008 | G1 / G2 / G3; SIGTERM/SIGKILL restart matrix |
| [REQ-SDK-020](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-015 | G1 / G2 / G3; Clean-install end-to-end demo |
| [REQ-SDK-021](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-014 | G1 / G2 / G3; >10 unavailable fetches без потери восстановимости |
| [REQ-SDK-022](docs/09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-CHAIN-006 | G1 / G2 / G3; Delayed finality и eventual successful result |

## SEC: 20 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-SEC-001](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Интеграционные подмены на каждой границе |
| [REQ-SEC-002](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Негативные криптографические векторы |
| [REQ-SEC-003](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка конфигурации, прав и отсутствия producer key у publisher |
| [REQ-SEC-004](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Негативные API-тесты каждой роли |
| [REQ-SEC-005](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка формата, БД, отзыва и логов |
| [REQ-SEC-006](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Browser/API-тесты session fixation, logout, cross-origin write |
| [REQ-SEC-007](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Попытка незаметной замены identity при рестарте |
| [REQ-SEC-008](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Несовпадение конфигурации с RPC |
| [REQ-SEC-009](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка максимума и значения maximum+1 |
| [REQ-SEC-010](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Fuzz corpus и oversized ABI offsets |
| [REQ-SEC-011](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка SQL grants и network policies |
| [REQ-SEC-012](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Golden vectors, испорченный setup, startup failure |
| [REQ-SEC-013](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Подмена blob, metadata, hash и object key |
| [REQ-SEC-014](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Redaction-тесты всех error paths |
| [REQ-SEC-015](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка audit до и после частичного сбоя |
| [REQ-SEC-016](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Запуск prod-like с demo auth и port scan стенда |
| [REQ-SEC-017](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Fault injection; проверка запрета подписи и применения |
| [REQ-SEC-018](docs/10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; SSRF/path traversal/redirect сценарии |
| [REQ-SEC-019](docs/10_SECURITY.md) | P1 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Версионированный security evidence bundle |
| [REQ-SEC-020](docs/10_SECURITY.md) | P1 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Учение по компрометации ключа |

## UI: 22 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-UI-001](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Browser navigation, refresh, back/forward |
| [REQ-UI-002](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Раскрытие подключения и скриншоты источников исследования |
| [REQ-UI-003](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Смешанные статусы одного event |
| [REQ-UI-004](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Все роли и прямые API requests |
| [REQ-UI-005](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Конкурентная активация и rollback policy |
| [REQ-UI-006](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Сравнение detail до/после activation |
| [REQ-UI-007](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Pause в фазах PREPARED/SIGNED/UNKNOWN |
| [REQ-UI-008](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Повтор клика, timeout, browser reload |
| [REQ-UI-009](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Ревизия UI/API и негативный тест |
| [REQ-UI-010](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Граничные и локализованные inputs |
| [REQ-UI-011](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Mock state gallery и E2E fixtures |
| [REQ-UI-012](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Потеря уведомлений, reconnect, slow client |
| [REQ-UI-013](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; XSS fixtures и scoped role |
| [REQ-UI-014](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Dry-run errors и actual run |
| [REQ-UI-015](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Zero samples, failed repeats, CI |
| [REQ-UI-016](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Проверка manifest и redaction |
| [REQ-UI-017](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Автоматическая и ручная accessibility проверка |
| [REQ-UI-018](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Browser matrix и ручная проверка |
| [REQ-UI-019](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Storage inspection и timeout после commit |
| [REQ-UI-020](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Error state и audit correlation |
| [REQ-UI-021](docs/11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Значения выше Number.MAX_SAFE_INTEGER |
| [REQ-UI-022](docs/11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Записанные результаты E2E и visual review |

## TEST: 10 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-TEST-001](docs/12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Матрица трассировки перед выпуском. |
| [REQ-TEST-002](docs/12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Сравнение TypeScript, Solidity и сохраненных векторов. |
| [REQ-TEST-003](docs/12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Отчет кампании и regression corpus. |
| [REQ-TEST-004](docs/12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Fault matrix, журнал транзакций, итоговое состояние. |
| [REQ-TEST-005](docs/12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Receipt, block roots, commitment и reader verification report. |
| [REQ-TEST-006](docs/12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Compatibility manifest и positive/negative probes. |
| [REQ-TEST-007](docs/12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Отчет нагрузки и параметры хоста. |
| [REQ-TEST-008](docs/12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Сравнение eventId, lane cursors, checkpoint и бизнес-состояния. |
| [REQ-TEST-009](docs/12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Машинный итог CI и реестр дефектов. |
| [REQ-TEST-010](docs/12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Проверка fixtures и конфигурации стенда. |

## BENCH: 8 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-BENCH-001](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Manifest и comparison matrix. |
| [REQ-BENCH-002](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Replay access audit и тест с измененным будущим. |
| [REQ-BENCH-003](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Source field каждой серии. |
| [REQ-BENCH-004](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Сверка ledger и conservation counts. |
| [REQ-BENCH-005](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Независимый повтор на чистом стенде. |
| [REQ-BENCH-006](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Hash протокола и chronology в отчете. |
| [REQ-BENCH-007](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Полнота итоговой таблицы. |
| [REQ-BENCH-008](docs/13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Раздельные acceptance и research reports. |

## OPS: 37 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-OPS-001](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Чистый checkout и build |
| [REQ-OPS-002](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Lockfile/digest audit и повторная сборка |
| [REQ-OPS-003](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; CLI smoke и bad-argument tests |
| [REQ-OPS-004](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Отсутствующие/ошибочные параметры, secret leak test |
| [REQ-OPS-005](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Запуск несовместимой комбинации flags |
| [REQ-OPS-006](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Медленный PostgreSQL, отсутствующий bucket, schema mismatch |
| [REQ-OPS-007](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Outage каждого dependency |
| [REQ-OPS-008](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; SIGTERM/SIGKILL в критических фазах |
| [REQ-OPS-009](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Migration integration suite |
| [REQ-OPS-010](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Required checks и workflow permissions |
| [REQ-OPS-011](docs/14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Полный evidence bundle |
| [REQ-OPS-012](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Unsupported-fork и unavailable-adapter fixtures |
| [REQ-OPS-013](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Проверка содержимого release bundle |
| [REQ-OPS-014](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Label budget test и secret redaction |
| [REQ-OPS-015](docs/14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Инъекции отказов и проверка срабатывания |
| [REQ-OPS-016](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Retention job dry-run и protected-range test |
| [REQ-OPS-017](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Проверка archive inventory и deletion plan |
| [REQ-OPS-018](docs/14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Restore в чистое окружение |
| [REQ-OPS-019](docs/14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Протокол двух разных учений |
| [REQ-OPS-020](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Повтор, race и timeout CLI/API |
| [REQ-OPS-021](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Ревизия команд и negative tests |
| [REQ-OPS-022](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Нагрузочная приемка reference host |
| [REQ-OPS-023](docs/14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Репетиция обновления и возврата |
| [REQ-OPS-024](docs/14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Export verification и оборванный run |
| [REQ-OPS-025](docs/14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Full roundtrip на реальном EL+CL/testnet |
| [REQ-OPS-031](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Timeout после принятия RPC и crash после send |
| [REQ-OPS-032](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Недостаточная fee, queued higher nonces |
| [REQ-OPS-033](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Остановка heads и рассинхронизация RPC |
| [REQ-OPS-034](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Reorg fixtures и conflicting finalized hash |
| [REQ-OPS-035](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Повреждение, удаление primary copy |
| [REQ-OPS-036](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Поздний predecessor и невосстановимый разрыв |
| [REQ-OPS-037](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Два валидно подписанных event одной позиции |
| [REQ-OPS-038](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Disconnect/disk-full/commit uncertainty |
| [REQ-OPS-039](docs/15_RUNBOOKS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Чистая машина/volumes и verified backup |
| [REQ-OPS-040](docs/15_RUNBOOKS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Producer и publisher key compromise exercises |
| [REQ-OPS-041](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Удаление reader index в тестовом deployment |
| [REQ-OPS-042](docs/15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Crash после consumer commit до ACK |

## ACC: 8 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-ACC-001](docs/16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Release manifest и CI provenance. |
| [REQ-ACC-002](docs/16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Test reports и defect register. |
| [REQ-ACC-003](docs/16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; A2 и A8 в выбранном scope, сетевой аудит зависимостей. |
| [REQ-ACC-004](docs/16_ACCEPTANCE.md) | P1 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; G5/G6 evidence. |
| [REQ-ACC-005](docs/16_ACCEPTANCE.md) | P1 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; G7 и независимый replay. |
| [REQ-ACC-006](docs/16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Compatibility manifest и UI/API states. |
| [REQ-ACC-007](docs/16_ACCEPTANCE.md) | P1 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Чистая установка другим исполнителем. |
| [REQ-ACC-008](docs/16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Подписанный внутри проекта acceptance record. |

## Полнота и использование

При подготовке архива проверены уникальность 314 деклараций и наличие соответствующей строки матрицы для каждой из них, а также существование всех упомянутых здесь T-IDs. Это проверка документа, не выполнение 137 сценариев. Для code review используются также инварианты [приложения A](appendices/A_GLOSSARY.md).

В цепочке «REQ → issue → code → test → run → evidence → gate» настоящее ТЗ задает первые два звена и план теста. Последующие звенья заполняются при разработке и не должны создаваться фиктивными ссылками.

## APP: 18 требований адаптации v1.1

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-APP-001](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-001 | G2/G4/G8 + C1/C3; T-APP-001, schema review |
| [REQ-APP-002](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-002 | G2/G4/G8 + C1/C3; T-APP-002, screenshot flow |
| [REQ-APP-003](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-003 | G2/G4/G8 + C1/C3; T-APP-003, SQL evidence без ручной подмены UI |
| [REQ-APP-004](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-004 | G2/G4/G8 + C1/C3; T-APP-004 |
| [REQ-APP-005](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-005 | G2/G4/G8 + C1/C3; T-APP-005 |
| [REQ-APP-006](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-006 | G2/G4/G8 + C1/C3; T-APP-006, crash boundaries |
| [REQ-APP-007](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-007 | G2/G4/G8 + C1/C3; T-APP-007, original protocol vectors |
| [REQ-APP-008](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-008 | G2/G4/G8 + C1/C3; T-APP-008 |
| [REQ-APP-009](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-003, T-APP-005 | G2/G4/G8 + C1/C3; T-APP-003, T-APP-005 |
| [REQ-APP-010](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-009 | G2/G4/G8 + C1/C3; T-APP-009 |
| [REQ-APP-011](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-010 | G2/G4/G8 + C1/C3; T-APP-010 |
| [REQ-APP-012](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-011 | G2/G4/G8 + C1/C3; T-APP-011 |
| [REQ-APP-013](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-012 | G2/G4/G8 + C1/C3; T-APP-012 |
| [REQ-APP-014](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-001, T-APP-006 | G2/G4/G8 + C1/C3; T-APP-001, T-APP-006, restore review |
| [REQ-APP-015](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-009, T-COURSE-005 | G2/G4/G8 + C1/C3; T-APP-009, T-COURSE-005 |
| [REQ-APP-016](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-COURSE-009, T-APP-002 | G2/G4/G8 + C1/C3; T-COURSE-009, T-APP-002 |
| [REQ-APP-017](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-006, T-APP-008 | G2/G4/G8 + C1/C3; T-APP-006, T-APP-008 |
| [REQ-APP-018](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-007, T-APP-010, T-COURSE-010 | G2/G4/G8 + C1/C3; T-APP-007, T-APP-010, T-COURSE-010 |

## CLOUD: 18 требований адаптации v1.1

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-CLOUD-001](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-001 | G4/G5/G8 + C1/C3; T-CLOUD-001 |
| [REQ-CLOUD-002](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-002 | G4/G5/G8 + C1/C3; T-CLOUD-002, migration/schema review |
| [REQ-CLOUD-003](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-003 | G4/G5/G8 + C1/C3; T-CLOUD-003 |
| [REQ-CLOUD-004](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-004 | G4/G5/G8 + C1/C3; T-CLOUD-004 |
| [REQ-CLOUD-005](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-005 | G4/G5/G8 + C1/C3; T-CLOUD-005 |
| [REQ-CLOUD-006](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-006 | G4/G5/G8 + C1/C3; T-CLOUD-006 |
| [REQ-CLOUD-007](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-007 | G4/G5/G8 + C1/C3; T-CLOUD-007 |
| [REQ-CLOUD-008](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-008, T-COURSE-011 | G4/G5/G8 + C1/C3; T-CLOUD-008, T-COURSE-011 |
| [REQ-CLOUD-009](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-009 | G4/G5/G8 + C1/C3; T-CLOUD-009 |
| [REQ-CLOUD-010](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-010 | G4/G5/G8 + C1/C3; T-CLOUD-010 |
| [REQ-CLOUD-011](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-004, T-CLOUD-010 | G4/G5/G8 + C1/C3; T-CLOUD-004, T-CLOUD-010 |
| [REQ-CLOUD-012](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-010 | G4/G5/G8 + C1/C3; T-CLOUD-010 |
| [REQ-CLOUD-013](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-003, T-CLOUD-012 | G4/G5/G8 + C1/C3; T-CLOUD-003, T-CLOUD-012 |
| [REQ-CLOUD-014](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-011 | G4/G5/G8 + C1/C3; T-CLOUD-011 |
| [REQ-CLOUD-015](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-002, T-CLOUD-012 | G4/G5/G8 + C1/C3; T-CLOUD-002, T-CLOUD-012 |
| [REQ-CLOUD-016](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-008 | G4/G5/G8 + C1/C3; T-CLOUD-008, deployment review |
| [REQ-CLOUD-017](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-009, T-CLOUD-012 | G4/G5/G8 + C1/C3; T-CLOUD-009, T-CLOUD-012 |
| [REQ-CLOUD-018](docs/24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-001, T-CLOUD-008, T-COURSE-011 | G4/G5/G8 + C1/C3; T-CLOUD-001, T-CLOUD-008, T-COURSE-011 |

## COURSE: 20 требований адаптации v1.1

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-COURSE-001](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001, T-COURSE-004, T-COURSE-008, T-COURSE-009, T-COURSE-010, T-COURSE-011, T-COURSE-012 | C0–C5; C5 заполняется по факту; R1 acceptance record G0–G8 и учебная матрица C0–C5; ни один обязательный критерий не скрыт как N/A. |
| [REQ-COURSE-002](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001, T-COURSE-012 | C0–C5; C5 заполняется по факту; Course metadata, подтверждение темы/слота и актуальный календарь; C0 и C5. |
| [REQ-COURSE-003](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Структурная проверка DOCX/PDF; T-COURSE-001. |
| [REQ-COURSE-004](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Сверка бланка с официальным источником, реквизитов с course metadata и первой страницы PDF; T-COURSE-001. |
| [REQ-COURSE-005](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Переход по каждой записи оглавления в итоговом файле и сверка с физической страницей; T-COURSE-001. |
| [REQ-COURSE-006](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-002 | C0–C5; C5 заполняется по факту; Каждая задача связана с разделом реализации, evidence и выводом; T-COURSE-002. |
| [REQ-COURSE-007](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-003 | C0–C5; C5 заполняется по факту; Проверка матрицы аналогов и границ новизны; T-COURSE-003. |
| [REQ-COURSE-008](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-004 | C0–C5; C5 заполняется по факту; UML class и sequence из приложения E отражают текущий release; T-COURSE-004. |
| [REQ-COURSE-009](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-004 | C0–C5; C5 заполняется по факту; Схемы отчёта совпадают с migrations и docs/07/24; T-COURSE-004. |
| [REQ-COURSE-010](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-008, T-COURSE-009 | C0–C5; C5 заполняется по факту; Визуальная проверка и навигационная обходная сессия; T-COURSE-008 и T-COURSE-009. |
| [REQ-COURSE-011](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-005 | C0–C5; C5 заполняется по факту; Новый проверяющий выполняет инструкцию без устных дополнений; T-COURSE-005. |
| [REQ-COURSE-012](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-010 | C0–C5; C5 заполняется по факту; Пошаговый UI-сценарий, локальная persistence проверка и отрицательный кейс после публикации; T-COURSE-010. |
| [REQ-COURSE-013](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-011 | C0–C5; C5 заполняется по факту; Два устройства, сведения о remote deployment без секретов, correlation/revision evidence и fault cases; T-COURSE-011. |
| [REQ-COURSE-014](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-005 | C0–C5; C5 заполняется по факту; Screenshot index, release/config references и ручная сверка каждого шага; T-COURSE-005. |
| [REQ-COURSE-015](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-006 | C0–C5; C5 заполняется по факту; Goal-to-result matrix и ссылки на evidence; T-COURSE-006. |
| [REQ-COURSE-016](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-007 | C0–C5; C5 заполняется по факту; Reference map между инженерными S-ID и нумерацией отчёта, проверка каждой ссылки; T-COURSE-007. |
| [REQ-COURSE-017](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-007 | C0–C5; C5 заполняется по факту; Сверка code excerpts с release tree и secret scan; T-COURSE-007. |
| [REQ-COURSE-018](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Formatting checklist и постраничный review; T-COURSE-001. |
| [REQ-COURSE-019](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-012 | C0–C5; C5 заполняется по факту; Rehearsal record, launch rehearsal и T-COURSE-012; подтверждения реальной защиты заполняются отдельно. |
| [REQ-COURSE-020](docs/22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-003, T-COURSE-006, T-COURSE-012 | C0–C5; C5 заполняется по факту; Evidence audit, disclosure ограничений и корректный grading sheet; T-COURSE-003, T-COURSE-006 и T-COURSE-012. |

Все дополнительные строки также PLANNED. Привязка COURSE к12критериям/баллам/страницамPDF и конкретнымEV/SC приведена в22/F. Программные T-APP/CLOUD не заменяют ручной review отчёта и live defense. Внешний C5 не блокирует построение проверенного технического release; факт защиты не выводится из PASS CI.


---

<a id="chapter-24"></a>

# 22. Адаптация к критериям курсовой работы ГУАП

*Модульный источник: [docs/22_COURSEWORK_ALIGNMENT.md](docs/22_COURSEWORK_ALIGNMENT.md).*


**Версия ТЗ: 1.1.0. Дата сверки: 28 ноября 2026 года.** Назначение главы — связать полный проект BlobBus с требованиями учебной работы и сделать соответствие проверяемым. Статус всех испытаний продукта и материалов защиты на момент составления ТЗ — **PLANNED / NOT_RUN**. Наличие требования в этом документе не означает, что оно уже реализовано или оценено преподавателем.

## 22.1. Основание и пределы адаптации

Источник **COURSE-2026** — предоставленный пользователем документ ГУАП «Критерии выполнения и защиты курсовой работы “Проектирование и разработка информационной системы”», дисциплина «Проектирование информационных систем», преподаватель Мирошниченко Н. И., Санкт-Петербург, 2026, 25 страниц. В ссылках вида `[COURSE-2026, с. 8]` используются напечатанные номера страниц PDF. Реестр внешних источников находится в [20_SOURCES.md](docs/20_SOURCES.md).

Критерии требуют полного цикла разработки информационной системы: анализ предметной области, проектирование, работающий продукт с интерфейсом, локальной и облачной БД, отчёт и публичная защита. Выбор языка, framework и СУБД не ограничен лабораторным стеком. Поэтому TypeScript, Fastify, Next.js, PostgreSQL и SQLite сохраняются; вводить Express либо другой маршрутизатор только ради упоминания в лабораторных не требуется. [COURSE-2026, с. 4–6]

Адаптация **расширяет состав полного R1**. Все исходные обязательства по протоколу BB-1, обоим транспортам, независимому reader, доставке, scheduler, восстановлению, восьми benchmark presets, отказным испытаниям и воспроизводимому исследованию остаются в силе. Добавления описаны в [24_LOCAL_CRUD_AND_CLOUD.md](docs/24_LOCAL_CRUD_AND_CLOUD.md), требования к отчёту и защите — в [23_REPORT_AND_DEFENSE.md](docs/23_REPORT_AND_DEFENSE.md). Приёмка курсовой дополняет G0–G8 из [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md).

Приоритет P1 в этой главе означает **обязательное завершение к поставке R1 и защите**, а не пожелание. P0 остаётся этапом разработки. Демонстрационный MVP с пустым Benchmark Lab, без реального облачного подключения или без полного исследования нельзя выдавать за весь выполненный проект. Изолированное выполнение учебных строк таблицы также не заменяет выполнение полного R1.

Технический release candidate и комплект для защиты формируются до внешней подачи и выступления. C0–C4 подтверждают подготовку, C5 — фактическую академическую сдачу после этих действий. Ожидание даты защиты не требует блокировать уже проверенный build, но такой build нельзя называть защищённой курсовой или снабжать вымышленной оценкой.

## 22.2. Состав расширения

| Область | Сохраняемый результат | Добавляемое требование | Граница, которую нельзя нарушать |
| --- | --- | --- | --- |
| Прикладной процесс | GPU job events, business projection, atomic outbox/inbox | Черновик задания JobDraft с полным CRUD через UI, сохранением в локальной SQLite и публикацией в основной pipeline | Изменение/удаление допускается до публикации; signed events и опубликованный snapshot не редактируются ради CRUD |
| Облачные данные | Локальные PostgreSQL/SQLite и отдельный архив | Реальная общая PostgreSQL для профилей рабочего пространства, сохранённых представлений и заметок; доступ через BFF с другого устройства, собственный сервер или Supabase | Ethereum RPC, blockchain state и S3/MinIO сами по себе не выполняют роль общей прикладной БД; сервер и БД могут находиться на одной машине |
| UI | Потоки и политики, события и восстановление, полноценный Benchmark Lab | Рабочие экраны списка/карточки заданий и облачного рабочего пространства, понятная навигация, документированный account lifecycle | Минимум три самостоятельных экрана — нижняя граница; модальные окна и неработающие заглушки не засчитываются как функциональные экраны |
| Архитектура | Разделение publisher, reader, producer, consumer и BFF | Как минимум две формальные UML-модели с объяснением, локальная и облачная структуры данных | Простая блок-схема не объявляется автоматически выполнением требования UML |
| Исследование | Сильные baselines, frozen method, raw evidence, отрицательные результаты | Изложение предметной области, обоснование собственного вклада и объяснение результатов на защите | Не приписывать новизну базовой идее blob messaging, не переносить чужие выигрыши на BlobBus |
| Отчёт | Полное инженерное ТЗ и документация продукта | Отдельная пояснительная записка установленной структуры и оформления, пользовательская инструкция со скриншотами каждого шага | Markdown ТЗ не выдаётся за готовую пояснительную записку и не содержит вымышленных результатов реализации |
| Передача | Release manifest, clean install, runbooks и acceptance record | Презентация, репетиция, живая демонстрация, подтверждения подачи и защиты | Видео является резервным материалом; runnable приложение остаётся обязательным |

Проектные решения в этой таблице конкретизируют, как BlobBus выполняет критерии. Они не являются цитатой о том, что кафедра требует именно Supabase, SQLite, job drafts либо Ethereum. Обязательные свойства взяты из COURSE-2026, с. 7–14; выбор реализации — часть настоящего ТЗ.

## 22.3. Реестр требований учебного контура

| ID | Требование | Приоритет | Метод проверки |
| --- | --- | --- | --- |
| REQ-COURSE-001 | Сохранить полный объём исходного R1 и закрыть все 12 базовых критериев курсовой; не подменять R1 набором минимальных экранов или отдельной демонстрацией CRUD. | P1 | R1 acceptance record G0–G8 и учебная матрица C0–C5; ни один обязательный критерий не скрыт как N/A. |
| REQ-COURSE-002 | Вести подтверждённые сведения о теме, подразделении, студенте, группе, преподавателе, слоте защиты и предельном сроке подачи; неизвестные поля явно обозначать и не выдумывать согласование или даты. | P1 | Course metadata, подтверждение темы/слота и актуальный календарь; C0 и C5. |
| REQ-COURSE-003 | Подготовить самостоятельный отчёт из девяти обязательных структурных элементов в порядке с. 10 COURSE-2026; инженерный архив сохранить отдельным артефактом. | P1 | Структурная проверка DOCX/PDF; T-COURSE-001. |
| REQ-COURSE-004 | Использовать подходящий подразделению официальный бланк ГУАП «Пояснительная записка к курсовой работе (проекту)», заполнить фактические реквизиты; считать титульный лист первой страницей без напечатанного номера. | P1 | Сверка бланка с официальным источником, реквизитов с course metadata и первой страницы PDF; T-COURSE-001. |
| REQ-COURSE-005 | Создать автоматически собираемое кликабельное содержание на стилях заголовков с актуальными названиями и номерами страниц; обновить поля после окончательной верстки. | P1 | Переход по каждой записи оглавления в итоговом файле и сверка с физической страницей; T-COURSE-001. |
| REQ-COURSE-006 | Во введении сформулировать актуальность, цель, конкретные проверяемые задачи и структуру работы; не формулировать результаты исследования как уже доказанные до испытаний. | P1 | Каждая задача связана с разделом реализации, evidence и выводом; T-COURSE-002. |
| REQ-COURSE-007 | Сохранить полноценный анализ предметной области: уместную историю, не менее трёх релевантных существующих решений, возможности/ограничения, вывод и точное отличие BlobBus с первичными источниками. | P1 | Проверка матрицы аналогов и границ новизны; T-COURSE-003. |
| REQ-COURSE-008 | Включить в проектирование назначение, аудиторию, функции, стек и как минимум две UML-диаграммы разных подходящих типов с текстовым объяснением сущностей/взаимодействий. | P1 | UML class и sequence из приложения E отражают текущий release; T-COURSE-004. |
| REQ-COURSE-009 | Документировать таблицы, поля, типы, связи и владельцев локальных и облачных данных, транзакционные границы, миграции и правила доступа; отличать облачную прикладную БД от blockchain и архива. | P1 | Схемы отчёта совпадают с migrations и docs/07/24; T-COURSE-004. |
| REQ-COURSE-010 | Представить обоснованный визуальный дизайн, responsive состояния ноутбука/телефона и карту всех рабочих экранов; обеспечить минимум три самостоятельных функциональных экрана с навигацией без ручного ввода URL. | P1 | Визуальная проверка и навигационная обходная сессия; T-COURSE-008 и T-COURSE-009. |
| REQ-COURSE-011 | Сделать раздел реализации основным по объёму и самостоятельной пользовательской инструкцией: все экраны, ключевые действия, account creation в принятой модели, вход/выход и понятные состояния результата/ошибки. | P1 | Новый проверяющий выполняет инструкцию без устных дополнений; T-COURSE-005. |
| REQ-COURSE-012 | Показать полный Create/Read/Update/Delete ключевой локальной сущности JobDraft через интерфейс и фактическое сохранение после перезагрузки; запретить редактирование и удаление опубликованного задания/истории. | P1 | Пошаговый UI-сценарий, локальная persistence проверка и отрицательный кейс после публикации; T-COURSE-010. |
| REQ-COURSE-013 | Показать реальное подключение удалённой облачной БД и изменение общей записи с первого устройства, видимое на втором после чтения; сохранить аутентификацию, scope и явное поведение при outage/conflict. | P1 | Два устройства, сведения о remote deployment без секретов, correlation/revision evidence и fault cases; T-COURSE-011. |
| REQ-COURSE-014 | Для каждого описанного пользовательского шага иметь фактический читаемый скриншот того же release и состояния; связывать изображение с текстом, условием, результатом и evidence ID. | P1 | Screenshot index, release/config references и ручная сверка каждого шага; T-COURSE-005. |
| REQ-COURSE-015 | В заключении сопоставить выполненные задачи с фактическими результатами, назвать реальные трудности/решения, ограничения и обоснованные направления развития. | P1 | Goal-to-result matrix и ссылки на evidence; T-COURSE-006. |
| REQ-COURSE-016 | Оформить источники по ГОСТ Р 7.0.100-2018 в порядке первого упоминания в отчёте, с арабской нумерацией; обеспечить точное соответствие ссылок и записей. | P1 | Reference map между инженерными S-ID и нумерацией отчёта, проверка каждой ссылки; T-COURSE-007. |
| REQ-COURSE-017 | Включить в приложение содержательный код фактического release: local/cloud connection, серверные маршруты и ключевую логику; указать commit/файлы, исключить секреты и массивы обычной вёрстки. | P1 | Сверка code excerpts с release tree и secret scan; T-COURSE-007. |
| REQ-COURSE-018 | Оформить пояснительную записку по точным параметрам с. 15–17 COURSE-2026, проверить весь отрендеренный итоговый PDF, подписи, ссылки, нумерацию и переносы. | P1 | Formatting checklist и постраничный review; T-COURSE-001. |
| REQ-COURSE-019 | Подготовить презентацию, ответы на вопросы, runnable стенд, живую демонстрацию и репетицию; при записи видео обозначить реальную дату/версию и сохранить возможность показа функций вживую. | P1 | Rehearsal record, launch rehearsal и T-COURSE-012; подтверждения реальной защиты заполняются отдельно. |
| REQ-COURSE-020 | Разделять требования, результаты и прогноз оценки; не считать EWMA/EDF/DRR обученной AI-моделью, не присваивать себе бонусы, не скрывать failed/blocked проверки и не выдавать будущие материалы за готовые. | P1 | Evidence audit, disclosure ограничений и корректный grading sheet; T-COURSE-003, T-COURSE-006 и T-COURSE-012. |

## 22.4. Матрица 12 критериев

Таблица переносит **максимальные баллы критерия**, а не выставленную проекту оценку. Обязательны все строки. Верификация выполняется по фактическому release, итоговому отчёту и защите. Сумма базовых составляющих: 55 за отчёт, 25 за техническую реализацию, 20 за защиту. [COURSE-2026, с. 20]

| № | Критерий и максимум | Источник | Требования | Реализация / материал | Проверка и свидетельства |
| --- | --- | --- | --- | --- | --- |
| 1 | Оформление отчёта — 10 | с. 10–11, 15–17, 20 | REQ-COURSE-003, REQ-COURSE-004, REQ-COURSE-005, REQ-COURSE-018 | Официальный бланк, DOCX styles, auto TOC, итоговый PDF | T-COURSE-001; EV-COURSE-001, EV-COURSE-002, EV-COURSE-004 |
| 2 | Введение — 3 | с. 11, 20 | REQ-COURSE-006 | Актуальность, цель, задачи, структура | T-COURSE-002; EV-COURSE-005 |
| 3 | Анализ предметной области — 10 | с. 11–12, 20 | REQ-COURSE-007, REQ-COURSE-020 | Сравнение BAM, Blobscan, OP Stack batcher с явными различиями назначения; prior art scheduler; вывод о собственном вкладе | T-COURSE-003; EV-COURSE-006, EV-COURSE-026 |
| 4 | Проектирование — 12 | с. 7, 12, 20 | REQ-COURSE-008, REQ-COURSE-009, REQ-COURSE-010 | Архитектура, class/sequence UML, структуры local/cloud DB, стек, визуальные решения | T-COURSE-004; EV-COURSE-007, EV-COURSE-008, EV-COURSE-009 |
| 5 | Реализация как инструкция — 10 | с. 12–13, 20 | REQ-COURSE-011, REQ-COURSE-014 | Главный по объёму раздел с последовательными реальными screenshots каждого шага | T-COURSE-005; EV-COURSE-010, EV-COURSE-011 |
| 6 | Заключение — 3 | с. 13, 20 | REQ-COURSE-015, REQ-COURSE-020 | Задачи → результаты → ограничения → дальнейшее развитие | T-COURSE-006; EV-COURSE-012 |
| 7 | Источники и код — 7 | с. 13–14, 16–17, 20 | REQ-COURSE-016, REQ-COURSE-017 | ГОСТ bibliography, reference map, actual release code appendix | T-COURSE-007; EV-COURSE-013, EV-COURSE-014 |
| 8 | Визуальный дизайн — 10 | с. 7–8, 20 | REQ-COURSE-010 | Design tokens, композиция, единый visual language, desktop/mobile/error states | T-COURSE-008; EV-COURSE-009, EV-COURSE-015 |
| 9 | Экраны и навигация — 5 | с. 8, 20 | REQ-COURSE-010, REQ-COURSE-011 | Полноценные Jobs/карточка, Streams, Events, Benchmark Lab, Workspace и account flow | T-COURSE-009; EV-COURSE-016 |
| 10 | Локальная БД — 5 | с. 8, 13, 20 | REQ-COURSE-012 | UI → BFF → demo-producer → SQLite JobDraft; create/read/update/delete и publish boundary | T-COURSE-010; EV-COURSE-017, EV-COURSE-018 |
| 11 | Облачная БД — 5 | с. 9, 20 | REQ-COURSE-013 | BFF → общая PostgreSQL; server+DB на A и клиент B либо hosted provider | T-COURSE-011; EV-COURSE-019, EV-COURSE-020 |
| 12 | Доклад, презентация, ответы — 20 | с. 18–21 | REQ-COURSE-002, REQ-COURSE-019, REQ-COURSE-020 | Презентация, живой стенд, репетиция, объяснение архитектуры, результатов и ограничений | T-COURSE-012; EV-COURSE-021, EV-COURSE-022, EV-COURSE-023, EV-COURSE-024 |

Полный каталог EV-COURSE и правила его заполнения приведены в [F_COURSEWORK_EVIDENCE.md](appendices/F_COURSEWORK_EVIDENCE.md). Статус требования задаёт качественную готовность; таблица не вычисляет оценку преподавателя и не обещает максимальный балл.

## 22.5. Нормы, допускающие неверное прочтение

### 22.5.1. Полнота анализа предметной области

На с. 11–12 у анализа предметной области присутствует оговорка «только для тем дипломной работы». При этом общая структура на с. 10 включает раздел 1, а таблица оценки на с. 20 выделяет ему 10 баллов и требует выполнение всех обязательных пунктов. Для BlobBus сохраняется полный анализ. Это устраняет содержательное противоречие без ослабления проекта. ТЗ не утверждает, что тема уже согласована как часть ВКР. [COURSE-2026, с. 10–12, 20]

Требование документа «не менее двух-трёх» решений конкретизировано в проекте как **не менее трёх**. Выбираются BAM, Blobscan и OP Stack batcher; отдельно поясняется, что Blobscan является explorer/indexer, а OP Stack batcher решает задачу публикации rollup data, поэтому они являются смежными аналогами по отдельным функциям. Только BAM используется как наиболее близкий программный аналог общей области. AMFS и исследования batching/cost/fairness дополняют научный обзор, но не подменяют обзор программных решений. Источники и ограничения сравнения — [20_SOURCES.md](docs/20_SOURCES.md).

### 22.5.2. Содержательный local CRUD

Полное CRUD означает пользовательские действия создания, чтения, изменения и удаления записи одной осмысленной ключевой сущности. Просмотр events, перевыпуск immutable policy version, revoke key либо disable account не заменяют эту цепочку. В BlobBus ею становится **JobDraft**, напрямую связанный с работой demo-producer. После публикации создаётся неизменяемый business/outbox snapshot; опубликованная история не удаляется. Физический DELETE допустим для непубликованного draft по правилам главы 24. [COURSE-2026, с. 8, 13; конкретная сущность и инварианты — проектное решение]

SQL inspection используется как дополнительное подтверждение persistence, а не как пользовательская демонстрация. Преподаватель должен видеть CRUD через UI. Повторное открытие страницы и перезапуск компонента подтверждают, что записи не существуют только в памяти браузера.

### 22.5.3. Реальная облачная прикладная БД

«Общедоступная» в контексте требования с. 9 означает доступность изменений с разных устройств. Из этого не следует требование открыть анонимный SQL endpoint или отключить аутентификацию. В проекте принимается защищённая remote PostgreSQL с BFF, TLS и ограниченными правами. Проверяющий видит результат на двух устройствах через разрешённый аккаунт/рабочее пространство. [COURSE-2026, с. 9; реализация защиты — проектное решение]

Для текущей ветки курсовой принято уточнение владельца от 29.11.2026: машина A размещает сервер и БД, машина B обращается к серверу. Эта топология считается двумя машинами; отдельный третий хост БД или коммерческий provider не являются дополнительным критерием. Владелец подтвердил прежний запуск такой конфигурации. Это пользовательское подтверждение, а не новое автоматическое измерение; старые результаты одного физического test host не переименовываются. Точные технические условия — §24.1–24.2.

Источник canonicality Ethereum, протокольные подписи, durable local outbox/inbox и работа consumer остаются отдельными контурами. Изменение заметки в облаке не делает event VALID, FINALIZED либо APPLIED. Outage облачной UI-функции не оправдывает подстановку mock rows и не должен останавливать уже работающий подписанный pipeline.

### 22.5.4. Регистрация и авторизация

Документ требует показать полный цикл регистрации и авторизации, если он реализован. BlobBus использует **создание аккаунта владельцем**, а не открытую саморегистрацию. Инструкция показывает реальный owner UI: заполнение формы создания пользователя, назначение роли/scope, передачу первоначальных данных принятой безопасной процедурой, первый вход, смену первоначального пароля, открытие облачного профиля и выход. Если будущая реализация добавит invite/self-service registration, вся дополнительная цепочка включается в инструкцию и проверки. Нельзя изображать несуществующую форму публичной регистрации только для скриншота. [COURSE-2026, с. 13]

### 22.5.5. Обученная AI-модель и бонус

AI-интеграция необязательна для максимальной базовой оценки. Применение готовой обученной модели либо внешнего AI API допускается; собственного обучения документ не требует. В BlobBus опциональная функция может объяснять результаты benchmark по разрешённым агрегатам и ссылкам на детерминированные метрики. Её наличие, версия модели, вход и выход должны быть реально продемонстрированы. [COURSE-2026, с. 9, 13, 21]

EWMA, EDF, DRR, арифметические эвристики и использование помощника при написании кода сами по себе не являются интеграцией обученной модели в продукт. AI-модуль не управляет signer, nonce, бюджетом, cursor, доказательствами финальности или проверкой подписей; его пояснения не заменяют таблицы измерений. Нереализованный модуль указывается как дальнейшее развитие и не используется для заявки на бонус.

## 22.6. Учебные проверки

Проверки T-COURSE дополняют технические тесты из [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md). Они могут сочетать review, пользовательскую сессию и автоматические проверки документов; это не основание писать бессодержательные unit tests для текста. Общие предусловия: зафиксированный release, известная configuration, свежий отчёт, реальные evidence artifacts и доступ проверяющего. Исходный статус каждого случая — **NOT_RUN**.

| ID | Предусловие и действия | Наблюдаемое условие PASS | Основание FAIL / BLOCKED |
| --- | --- | --- | --- |
| T-COURSE-001 | Открыть итоговые DOCX/PDF, сверить официальную форму, девять структурных элементов, heading styles, TOC, поля, шрифт, интервалы, page/figure/table/appendix numbering; просмотреть все страницы. | Реквизиты фактические; TOC ведёт к правильным страницам; правила 23.4 выполнены во всём файле; титульный лист учтён без номера. | Самодельный титульник, ручное/устаревшее содержание, пропущенный элемент или неверное оформление — FAIL; отсутствующий итоговый файл — BLOCKED. |
| T-COURSE-002 | Сопоставить введение с исходной целью BlobBus, списком задач, содержанием и финальным result matrix. | Цель одна и проверяема; все задачи имеют способ проверки; актуальность и структура изложены; будущие результаты не объявлены состоявшимися. | Общие обещания без измеримого результата, непроверяемая новизна либо цель, не соответствующая реализованному scope. |
| T-COURSE-003 | Проверить не менее трёх программных аналогов, источники функций/ограничений, отличие прямого аналога от смежного, научный prior art и соответствие claims измерениям. | Каждая сравнительная оценка прослеживается к источнику либо честно указанной границе; собственный вклад отделён от существующей базовой идеи; результаты не выдуманы. | Unsupported world-first claim, отсутствие аналогов/источников, чужие проценты как результат BlobBus, EWMA как обученный AI. |
| T-COURSE-004 | Сверить architecture/stack/DB tables с release, class и sequence UML с кодом/инвариантами, описание визуальных решений с UI. | Есть минимум две UML-диаграммы с пояснениями, полный local/cloud ownership, поля/типы/связи и понятная transaction boundary; нет противоречия live API. | Только flowchart, неверные связи данных, отсутствующая cloud schema или diagram, изображающая несуществующий компонент как реализованный. |
| T-COURSE-005 | Новый пользователь следует главе 3: account creation/login, навигация, CRUD, публикация, наблюдение, cloud edit, benchmark/recovery; сравнить каждый шаг с соответствующим screenshot. | Глава 3 основная по объёму; для каждого шага понятны исходное состояние, действие и ожидаемый результат; снимки того же release; все реализованные экраны описаны. | Инструкция из общих фраз, нет скриншотов шагов, показан только SQL, нет полного account flow либо воспроизведение требует неописанных действий. |
| T-COURSE-006 | Сопоставить заключение с введением и фактическим acceptance/research evidence. | Для каждой задачи указан достигнутый результат или честное ограничение; реальные трудности/решения объяснены; future work отделён от R1. | Недоказанная «полная готовность», скрытый FAIL, придуманные измерения или отсутствие связи с целью. |
| T-COURSE-007 | Обойти ссылки текста в порядке первого упоминания; проверить bibliography и каждый excerpt приложения по commit/file manifest; выполнить redaction review. | Нумерация и ГОСТ-описание согласованы, нет осиротевших ссылок; код содержательный, совпадает с release и включает local/cloud integration; секреты отсутствуют. | Случайная алфавитная нумерация, мёртвые/неверные ссылки, чужой/несуществующий код, секреты, приложение из обычной разметки. |
| T-COURSE-008 | Открыть реальные экраны на ноутбуке и телефоне, основные error/loading/empty states; пройти клавиатурой ключевые формы, проверить design tokens и читаемость. | Иерархия, палитра, типографика, spacing и responsive layout согласованы; данные и действия доступны; invalid/unavailable не скрыты красивыми макетами. | Только desktop screenshot, горизонтальный overflow всего интерфейса, перекрытые кнопки, нечитаемые состояния или декоративные фиктивные цифры. |
| T-COURSE-009 | Войти и обойти все основные routes через меню/кнопки; открыть карточку, вернуться, обновить страницу, использовать back/forward. | Как минимум три функционально самостоятельных экрана реально работают; Jobs, Events, Streams, Benchmark Lab и Workspace доступны согласно роли; навигация не требует ручного URL. | Пустой shell считается экраном, основная связь только URL вручную, модальные окна объявлены самостоятельными pages. |
| T-COURSE-010 | Через UI создать отдельный draft, прочитать после refresh, изменить, повторно открыть, удалить и проверить отсутствие после перезапуска; другой draft опубликовать и попытаться изменить/удалить. | Непубликованный draft проходит полноценный CRUD в локальной БД; physical deletion подтверждён; опубликованный snapshot, outbox и события защищены, отрицательные операции не изменяют историю. | Browser-only state, delete только скрывает строку без заданной semantics, CRUD выполнен SQL-командой, удаление затронуло signed history. |
| T-COURSE-011 | Устройство A изменяет разрешённую общую запись; B читает её в новой сессии/после refresh; затем проверить stale revision, чужой scope и недоступность общей DB. Сервер и БД могут находиться на A. | B видит подтверждённую revision A из серверной DB; stale write отклонён; чужие данные недоступны; outage честно показан без mock success; локальный основной pipeline не изменён. | Только две вкладки одного устройства без подтверждения второго; запись лишь в browser cache; открыты credentials; outage выдаётся за save success. |
| T-COURSE-012 | Провести репетицию по презентации, запустить стенд по документации, выполнить live CRUD/cloud/event/benchmark/recovery сценарии по запросу проверяющего и ответить на вопросы. | Обучающийся объясняет область, architecture, trust, реализованные функции, результаты и ограничения; стенд runnable; слайды и evidence относятся к одному release; сроки/подача отмечены фактически. | Только видео или слайды, невозможность запустить функцию, незнание ключевых решений, ложные заявления о бонусах/оценке/сданной работе. |

## 22.7. Проходы учебной приёмки

Точное оформление C0–C5 находится в [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md). Используется единая семантика: PASS — проверено по evidence; FAIL — наблюдаемое несоответствие; BLOCKED — проверку нельзя провести; NOT_RUN — не выполнялась. Неизвестный слот защиты либо ещё не состоявшаяся защита не получают PASS автоматически.

| Gate | Условие готовности | Когда формируется |
| --- | --- | --- |
| C0 | Подтверждены тема/реквизиты/актуальный календарь; зафиксирована baseline полного R1 и учебных требований | Во время планирования; техническую подготовку можно вести до получения внешних реквизитов |
| C1 | Рабочая система закрывает local/cloud CRUD, реальные экраны, UML и базовые технические критерии, сохраняя полный R1 | После интеграции и технических испытаний |
| C2 | Полный отчёт структурно и визуально проверен | После freeze реализации и подготовки реальных скриншотов |
| C3 | Evidence/research/references/code соответствуют release; claims воспроизводимы | Перед фиксацией submission candidate |
| C4 | Пройдены репетиция, запуск и живая демонстрация | Перед личным слотом защиты |
| C5 | Отчёт действительно подан, защита действительно состоялась; подтверждения и замечания сохранены | После внешних действий обучающегося и преподавателя |

Готовность к демонстрации нельзя путать с фактом академической сдачи. Программный агент может подготовить комплект, проверить его и помочь исправить замечания; он не должен самовольно отмечать посещение защиты, выставлять балл или заявлять согласование темы.

## 22.8. Шкала и календарные ограничения

Оценивание выполняет преподаватель. Базовая шкала: 90–100 — «отлично», 75–89 — «хорошо», 60–74 — «удовлетворительно», менее 60 — «неудовлетворительно»/незачёт. За фактическую AI-интеграцию предусмотрено до 5 бонусных баллов. До 3 баллов за лучшие вопросы другим обучающимся компенсируют потери спрашивающего на собственной защите. Общий итог не превышает 100; резервная защита ограничена 89. Бонусы не отменяют обязательные критерии. [COURSE-2026, с. 20–21]

Защиты начинаются **1 декабря** и продолжаются до зачётной недели включительно; она является предельным сроком загрузки отчёта. Запись выполняется обучающимся через Яндекс-таблицу, ссылку преподаватель направляет в ноябре; не более 10 обучающихся в день. В самом PDF нет даты конкретной зачётной недели, личного слота и полного календаря группы. Эти сведения заполняются из фактического расписания. [COURSE-2026, с. 18–19]

Не переносить оценку усилий из [17_IMPLEMENTATION_PLAN.md](docs/17_IMPLEMENTATION_PLAN.md) в обещание закончить полный проект к 1 декабря. Дата начала защит не является автоматически личным дедлайном, а близость даты не разрешает удалять обязательные функции. При несоответствии объёма календарю фиксируются фактическая готовность, недостающие результаты и уточнённый план; завершённость не имитируется.

Тема согласуется с преподавателем до начала работы; изменение темы требует согласования и ограничено сроком не позднее месяца до начала защит. ТЗ сохраняет выбранную концепцию и не утверждает, что формальная процедура уже пройдена. Неизвестные студент/группа/подразделение/слот остаются незаполненными реквизитами будущего отчёта. [COURSE-2026, с. 6]



---

<a id="chapter-25"></a>

# 23. Пояснительная записка, материалы и проведение защиты

*Модульный источник: [docs/23_REPORT_AND_DEFENSE.md](docs/23_REPORT_AND_DEFENSE.md).*


**Версия: 1.1.0.** Эта глава задаёт полный процесс подготовки учебных материалов по реализованному BlobBus. Источник учебных норм — COURSE-2026, определённый в [22_COURSEWORK_ALIGNMENT.md](docs/22_COURSEWORK_ALIGNMENT.md). Самостоятельный отчёт, итоговые скриншоты, презентация и протокол защиты **ещё должны быть созданы на основе фактической реализации**. Настоящий Markdown — задание и рабочая структура, не готовая пояснительная записка и не свидетельство выполнения испытаний.

## 23.1. Состав сдаваемых материалов

| Артефакт | Назначение | Обязательное содержимое | Условие завершения |
| --- | --- | --- | --- |
| Пояснительная записка в редактируемом формате | Основной учебный отчёт | Официальный титульный лист, styles/TOC, девять структурных элементов, изображения, references и code appendix | Содержательный и постраничный review, актуальные поля TOC, отсутствие неразрешённых служебных placeholders |
| Итоговый PDF той же записки | Стабильная версия для проверки и подачи, если формат принимается в личном кабинете | Те же страницы и иллюстрации, кликабельное содержание, корректные шрифты и нумерация | Совпадает с финальной редактируемой версией; проверен после последнего изменения |
| Презентация | Публичное объяснение проблемы, проекта и результата | Предметная область, архитектура/UML, интерфейс, local/cloud, методы исследования, результаты, ограничения | Все утверждения привязаны к release/evidence; материал проверен на проекторе либо в целевом размере |
| Работающий стенд | Живая демонстрация по требованию преподавателя | Учебные аккаунты, реальные экраны, local CRUD, remote cloud DB, protocol pipeline, benchmark/recovery journeys | Запуск повторён по документации; fault fixtures отделены от happy path; нет production secrets |
| Evidence package | Проверка авторства результатов и воспроизводимости | Release/config manifest, тесты, receipts, research runs, screenshot index, diagram sources, code excerpts, checksums | Доступен проверяющему, содержит реальные материалы одного согласованного release |
| Короткая видеозапись | Резерв и наглядное дополнение доклада | Рабочая система, реальный release/date, несколько ключевых сценариев | Помечена как запись, не заменяет live demo; отсутствие видео не отменяет базовый максимум по критериям |
| Submission/defense record | Фактическое завершение учебного процесса | Подтверждение подачи, слот, дата защиты, замечания, итоговые действия | Заполнен после соответствующих внешних действий, без заранее выставленной оценки |

Обязательность отчёта, публичного доклада с презентацией и возможности живой демонстрации следует из COURSE-2026, с. 10–19. Видео приветствуется, но не названо обязательным. Формат файла, допустимый размер загрузки, способ передачи исходников и точный слот определяются фактическими указаниями преподавателя/личного кабинета: PDF не задаёт эти технические ограничения. Проект готовит редактируемый документ и PDF, чтобы версия для проверки была воспроизводимой.

Инженерный архив ТЗ, исходный repository, release build и учебная записка — разные артефакты. В записку включаются объяснения и отобранные доказательства; полные machine-readable логи и исследовательские таблицы остаются в evidence package с понятными ссылками. Большой лог не заменяет вывод, а аккуратный рисунок не заменяет результаты испытания.

## 23.2. Реквизиты и официальная форма

Титульный лист оформляется на официальном бланке ГУАП «Пояснительная записка к курсовой работе (проекту)»; самостоятельно нарисованный вариант недопустим. Требуемые сведения: дисциплина, тема, фамилия и инициалы обучающегося, группа, фамилия и инициалы преподавателя, город и год. [COURSE-2026, с. 10–11]

Официальный каталог: [ГУАП — Документация для учебного процесса](https://guap.ru/c/regdocs/docs/uch). На странице представлены разные бланки для подразделений. При подготовке отчёта выбрать форму по фактическому подразделению:

- [Пояснительная записка к курсовой работе (проекту), основная группа подразделений](https://fs.guap.ru/regdocs/2023/uch/titl/kurs.docx).
- [Пояснительная записка к курсовой работе, институт 8](https://fs.guap.ru/regdocs/2023/uch/titl/kurs_8.docx).

Ссылки взяты из официального каталога на дату сверки ТЗ; перед созданием отчёта проверить действующий вариант страницы. Подразделение обучающегося в исходных материалах не указано, поэтому конкретный бланк ещё не выбран. Не заменять бланк скриншотом, собственной таблицей или чужим заполненным титульным листом. Не менять нормативные элементы формы без реального указания преподавателя.

| Поле course metadata | Правило заполнения | Исходный статус |
| --- | --- | --- |
| `institution` | ГУАП | Известно из COURSE-2026 |
| `discipline` | «Проектирование информационных систем» | Известно из COURSE-2026 |
| `workingTitle` | Рабочая формулировка: «Проектирование и разработка информационной системы BlobBus для проверяемого обмена событиями и исследования их публикации в Ethereum» | Проектная формулировка; согласование не подтверждено |
| `approvedTopic` | Точное утверждённое название из фактического согласования | Не предоставлено |
| `topicApprovalEvidence` | Дата/способ подтверждения преподавателем | Не предоставлено |
| `studentName` / `group` | Фактические сведения обучающегося | Не предоставлены |
| `unit` / `titleTemplate` | Институт/факультет и соответствующий официальный бланк | Не предоставлены |
| `teacherName` | Мирошниченко Н. И. указан в предоставленных критериях; проверить применимость к текущей группе | Основание есть, реквизиты окончательного отчёта требуют сверки |
| `city` / `year` | Санкт-Петербург / фактический год выполнения | Город и 2026 указаны в критериях; год отчёта фиксируется по выполнению |
| `defenseSlot` | Дата и время из таблицы записи, включая часовой пояс при дистанционном формате | Не предоставлены |
| `reportUploadDeadline` | Точная дата зачётной недели/срока из текущего учебного расписания | Не предоставлена |
| `reportFreeze` / `rehearsalDate` | Внутренние даты подготовки относительно подтверждённого слота | Устанавливаются при планировании |
| `releaseCommit` / `buildDigest` | Конкретная реализация, по которой подготовлены иллюстрации и результаты | Возникнут после разработки |

Незаполненные сведения допускаются в рабочем шаблоне с явной пометкой. В финальном сдаваемом документе они должны быть заполнены фактически либо устранены как служебные поля. Агент разработки не придумывает фамилию, группу, согласование или слот; неизвестные внешние реквизиты не мешают выполнить остальную техническую работу.

## 23.3. Полная структура пояснительной записки

Порядок девяти элементов фиксирован таблицей 1 документа критериев. [COURSE-2026, с. 10–14]

| Порядок | Элемент | План содержания BlobBus | Проверяемый выход |
| --- | --- | --- | --- |
| 1 | Титульный лист | Официальная форма, согласованная тема и реквизиты | Correct template, фактические данные, первая страница без номера |
| 2 | СОДЕРЖАНИЕ | Автоматическое оглавление по heading styles | Кликабельные записи, все разделы/подразделы, актуальные номера |
| 3 | ВВЕДЕНИЕ | Актуальность, цель, задачи и краткая структура | Goal-to-evidence map |
| 4 | 1 Анализ предметной области | Задача обмена событиями, prior art, аналоги, ограничения, собственный вклад | Source-backed comparison и обоснованное problem statement |
| 5 | 2 Проектирование системы | Назначение, аудитория, архитектура, стек, UML, local/cloud DB, UI, trust/security, методика испытаний | Согласованные схемы/модели и rationale решений |
| 6 | 3 Реализация системы | Главный по объёму раздел: пользовательская инструкция по реальному приложению с screenshot каждого шага | Читатель воспроизводит все основные journeys |
| 7 | ЗАКЛЮЧЕНИЕ | Сопоставление задач и результатов, трудности, ограничения, развитие | Честный итог фактического release |
| 8 | СПИСОК ИСПОЛЬЗОВАННЫХ ИСТОЧНИКОВ | Стандарты, документация, аналоги, исследования и методические требования | Нумерация по первому упоминанию, ГОСТ Р 7.0.100-2018 |
| 9 | ПРИЛОЖЕНИЕ А и последующие | Содержательный код, при необходимости дополнительные доказательства | Actual release excerpts, local/cloud integration, безопасная публикация |

### 23.3.1. Введение

Рабочую цель сформулировать как проектирование, реализацию и проверку информационной системы для публикации подписанных событий через Ethereum blob/calldata, их независимой проверки и надёжного применения с исследованием стоимости, задержки и справедливости планирования. Это формулировка задания; прошедшее время и утверждение о достижении цели используются после реализации.

Задачи введения должны соответствовать реальному объёму, например:

1. Проанализировать существующие решения и исследовательские подходы, определить точную проблему и границы собственного вклада.
2. Спроектировать BB-1, архитектуру компонентов, схемы локальных и облачных данных и пользовательский интерфейс.
3. Реализовать JobDraft CRUD, безопасную публикацию, оба транспорта и independent reader.
4. Реализовать атомарное потребление, управление потоками, восстановление и проверяемые ограничения полноты.
5. Реализовать scheduler и воспроизводимое сравнение восьми presets на заранее определённой методике.
6. Проверить функциональность, устойчивость, доступность интерфейса, производительность и восстановление.
7. Подготовить пользовательскую инструкцию, учебные материалы и демонстрацию результатов.

Для каждой задачи заранее задать `task → requirement families → implementation → test/run → report subsection → conclusion statement`. Нельзя включать в цель гарантированный процент экономии или заявление о мировом первенстве. Актуальность объясняется прикладной проблемой и подтверждённым prior art, а не общей фразой о популярности blockchain. Требования к введению: COURSE-2026, с. 11.

### 23.3.2. Раздел 1 «Анализ предметной области»

Рекомендуемая структура:

| Подраздел | Содержание | Материалы проекта |
| --- | --- | --- |
| 1.1 Предметная область и развитие задачи | События распределённых приложений, публикация данных и проверка происхождения; краткая история только в пределах, нужных для понимания задачи | Концепция, docs/00, технические первичные источники |
| 1.2 Существующие программные решения | Не менее трёх решений: BAM, Blobscan, OP Stack batcher; точное назначение каждого и ограничения сравнения | docs/20, pinned source snapshots; не утверждать запуск чужого ПО, если он не выполнялся |
| 1.3 Исследовательские подходы | Batching/cost-wait, fairness, DRR, AMFS, trade-offs и известность базовых идей | Работы S21–S26 и docs/13 |
| 1.4 Требуемая система и границы новизны | Комбинация проверяемой доставки, bounded scheduler и воспроизводимого исследования; конкретные hypotheses | docs/00, docs/05, docs/13 |
| 1.5 Вывод по анализу | Какие ограничения будут проверяться, какие решения приняты и почему | Comparison-to-requirement map |

Сравнивать по сопоставимым свойствам: назначение, подписи и identity, способ публикации, batching, reader independence, архив/recovery, fairness/deadline, UI и исследовательская воспроизводимость. Ячейка «не найдено подтверждения» отличается от «функция отсутствует». Наличие функции в README не доказывает production reliability; отсутствие собственного запуска должно быть обозначено. Сохранять дату/commit документации.

В документах критериев имеется оговорка о дипломных темах, но полный анализ сохраняется для соответствия общей структуре и оценочному критерию; проект не упрощается. [COURSE-2026, с. 10–12, 20; трактовка для данного ТЗ — docs/22]

### 23.3.3. Раздел 2 «Проектирование системы»

| Подраздел | Что раскрыть | Что приложить |
| --- | --- | --- |
| 2.1 Назначение и пользователи | Producer, consumer, operator/owner, viewer, benchmark_runner; понятные задачи и role boundaries | Role/action matrix, основные use cases |
| 2.2 Архитектура и trust boundaries | Producer/outbox, publisher/nonce, chain, reader/archive, consumer/inbox, dashboard/BFF и cloud DB | Архитектурная схема с ownership и ссылками на главы ТЗ |
| 2.3 UML-модели | Структурная class model и поведенческий sequence; смысл каждой связи и transaction boundary | Не менее двух читаемых UML-диаграмм из приложения E, текстовое пояснение |
| 2.4 Технологический стек | Языки, runtime, frameworks, СУБД, cloud service, KZG/chain tooling и причины выбора | Actual pinned versions после M0, compatibility manifest; AI только если реализован |
| 2.5 Локальная модель данных | Publisher/reader/control PostgreSQL, demo-producer SQLite и consumer SQLite; JobDraft, business/outbox/inbox и invariants | Таблицы с полями/типами/ключами/relations и текст о purpose/ownership |
| 2.6 Облачная модель данных | Remote workspace/profile/saved view/note data, revision, access, connection and outage behavior | Cloud schema и flow BFF→DB; без credentials |
| 2.7 Проектирование интерфейса | Палитра, типографика, spacing, hierarchy, responsive layout, формы, состояния ошибок | Design tokens, схема routes, mockups либо фактические screenshots с подписью |
| 2.8 Протокол и надёжность | Event identity/signature, lane order, duplicate/conflict, canonicality, finality, availability, local application atomicity | Небольшие точные схемы и ссылки на техдокументацию; без переноса всей главы codec в отчёт |
| 2.9 Методика проверки и исследования | Приёмочные цели, failure model, baselines, cohorts, seeds, metrics и preregistration | Сводная test/research matrix; процедура получения будущих результатов |

Таблица БД должна содержать **наименование таблицы, поля, типы данных** и пояснение назначения/связей; допустим screenshot из инструмента проектирования при достаточной читаемости. Скрытые за screenshot связи и правила уникальности описываются текстом. [COURSE-2026, с. 12]

UML берётся из [E_UML_MODELS.md](appendices/E_UML_MODELS.md). Хранить исходный Mermaid вместе с export SVG/PNG, фиксировать версию renderer. Проверить изображение после вставки в документ: подписи читаемы при обычном масштабе, стрелки не пересекают текст, легенда согласована, нет обрезанных элементов. Class diagram объясняет предметные отношения, sequence — порядок взаимодействия и атомарные участки. Обе модели сопровождаются текстом, а не только рисунком. [COURSE-2026, с. 7]

### 23.3.4. Раздел 3 «Реализация системы»

Этот раздел является **основным по объёму** и читается как самостоятельная пользовательская инструкция. Каждый описываемый шаг сопровождается фактическим screenshot. Нельзя заменить инструкцию архитектурным эссе, несколькими коллажами или листингом SQL. [COURSE-2026, с. 12–13]

Внутренняя структура главы:

1. Условия доступа, роли и обозначения deployment/data source.
2. Создание аккаунта владельцем, первый вход, пароль, профиль и выход.
3. Навигация и основные экраны.
4. Создание, чтение, редактирование и удаление черновика задания.
5. Публикация другого черновика и наблюдение immutable события.
6. Потоки, политика и отдельные действия управления.
7. События, состояния доставки, ошибки и восстановление.
8. Облачное рабочее пространство и работа на двух устройствах.
9. Benchmark Lab: настройка, запуск, результат, экспорт и границы вывода.
10. Адаптивный интерфейс и основные состояния отказа.
11. Опциональная AI-функция — только если реально реализована.

У каждого шага есть: роль; исходный экран/состояние; действие; валидные входные данные без секретов; ожидаемое изменение; номер рисунка; путь следующего шага и, где нужно, типичная ошибка. Раздел объясняет видимые понятия: подпись не доказывает истинность GPU-вычисления; отправка не равна финальности; cloud note не меняет событие; accepted не означает APPLIED.

Следующий сценарный план использует screenshot IDs из приложения F. ID сохраняется при переименовании файла, а номер рисунка назначается по порядку появления в финальном отчёте. Если одно действие требует двух изображений до/после, они получают отдельные кадры `a`/`b` в screenshot index. Каждый дополнительный шаг, появившийся при реализации, получает свой снимок.

| Шаг | Действие пользователя и результат | Screenshot ID |
| --- | --- | --- |
| 3.1 | Открыть страницу входа, увидеть название среды и понятные labels формы | SC-001 |
| 3.2 | Войти как owner, открыть управление аккаунтами через интерфейс | SC-002 |
| 3.3 | Открыть форму создания пользователя, заполнить разрешённые поля/роль/scope | SC-003 |
| 3.4 | Подтвердить создание аккаунта и увидеть запись пользователя без повторного раскрытия секретов | SC-004 |
| 3.5 | Новому пользователю выполнить первый вход принятой процедурой | SC-005 |
| 3.6 | Изменить первоначальный пароль по реализованной policy и проверить результат | SC-006 |
| 3.7 | Открыть свой профиль/рабочее пространство, затем выполнить выход | SC-007 |
| 3.8 | Войти под рабочей ролью и перейти в список заданий кнопкой меню | SC-008 |
| 3.9 | Нажать создание черновика и увидеть поля с ограничениями | SC-009 |
| 3.10 | Заполнить JobDraft валидными учебными данными и сохранить | SC-010 |
| 3.11 | Открыть карточку сохранённого draft после обновления страницы | SC-011 |
| 3.12 | Изменить разрешённое поле draft и сохранить новую revision | SC-012 |
| 3.13 | Повторно открыть карточку и увидеть подтверждённое новое значение | SC-013 |
| 3.14 | Удалить этот непубликованный draft через подтверждённое действие UI | SC-014 |
| 3.15 | Обновить список и проверить отсутствие удалённого draft; объяснить границу удаления | SC-015 |
| 3.16 | Создать отдельный draft для публикации и открыть preview | SC-016 |
| 3.17 | Подтвердить публикацию, увидеть опубликованный snapshot/event reference и отсутствие дальнейшего edit/delete | SC-017 |
| 3.18 | Перейти по ссылке event в Explorer, увидеть разные оси signature/availability/finality/delivery | SC-018 |
| 3.19 | Дождаться реального FINALIZED/APPLIED либо показать честное промежуточное состояние с объяснением | SC-019 |
| 3.20 | Открыть «Потоки и политики», выбрать stream/lane и прочитать backlog/sequence/status | SC-020 |
| 3.21 | Создать разрешённый policy draft, изменить параметр и выполнить validation/preview | SC-021 |
| 3.22 | Активировать проверенную версию и показать history, сохраняя deadlines ранее принятых событий | SC-022 |
| 3.23 | Выполнить разрешённый pause/resume либо flush, объяснив конкретное действие и текущий статус | SC-023 |
| 3.24 | Открыть подробности события и связанные occurrences/attempts, прочитать точные значения | SC-024 |
| 3.25 | На отдельном fixture открыть BLOCKED_GAP или CONFLICT и увидеть безопасные действия без кнопки SKIP | SC-025 |
| 3.26 | Запустить разрешённую процедуру retrieval/recovery и наблюдать результат операции | SC-026 |
| 3.27 | Открыть cloud workspace на устройстве A, проверить доступный профиль/сохранённые представления | SC-027 |
| 3.28 | Изменить общую cloud запись и дождаться подтверждения новой revision | SC-028 |
| 3.29 | На устройстве B войти в разрешённый scope и прочитать ту же запись после refresh | SC-029 |
| 3.30 | На устаревшей форме показать conflict revision и получить свежую запись без молчаливой перезаписи | SC-030 |
| 3.31 | Показать контролируемую cloud outage: несохранённая форма остаётся понятной, ложного success нет | SC-031 |
| 3.32 | Открыть полноценный Benchmark Lab, выбрать доступный preset/workload | SC-032 |
| 3.33 | Выполнить dry-run и проверить manifest, limits, допустимый deployment и источник данных | SC-033 |
| 3.34 | Запустить разрешённый run и наблюдать реальные фазы/progress | SC-034 |
| 3.35 | Открыть результат: cost/latency/fairness/coverage с единицами, missing values и runId | SC-035 |
| 3.36 | Сравнить presets при одинаковой методике и объяснить фактический вывод | SC-036 |
| 3.37 | Экспортировать evidence и показать привязку к config/release/seed/checksum | SC-037 |
| 3.38 | Открыть ключевые маршруты на телефоне, выполнить navigation/form flow | SC-038 |
| 3.39 | Показать keyboard/focus/validation и читабельное состояние ошибки ввода | SC-039 |
| 3.40 | Показать отказ доступа для неподходящей роли без раскрытия чужих данных | SC-040 |
| 3.41 | Показать истёкшую сессию и безопасное возвращение к входу | SC-041 |
| 3.42 | Показать независимое восстановление/итоговую consumer projection на заданном диапазоне | SC-042 |
| 3.43 | Открыть сохранённый cloud view или note, объяснить его отличие от immutable event | SC-043 |
| 3.44 | Завершить пользовательскую сессию и увидеть состояние выхода | SC-044 |
| 3.45 | При реализованном AI отправить разрешённые агрегаты и показать маркированное пояснение с source metrics | SC-045 |

SC-045 имеет статус `OPTIONAL_NOT_IMPLEMENTED` до реальной AI-интеграции и не создаёт пробел обязательной инструкции. Неработающие будущие controls не описываются как выполненные шаги. Для полной R1 поставки остальные функциональные сценарии должны быть реализованы, но их порядок и деление на рисунки уточняются по фактическому UI без потери охвата.

Финальность chain не ускоряется ради скриншота. Для защиты можно заранее подготовить достоверный finalized пример, отдельно показав время текущей отправки и ожидания; это не означает присвоение FINALIZED вручную. Во всех simulation и fixture кадрах обязателен соответствующий label, и они не заменяют реальные chain/cloud evidence.

### 23.3.5. Заключение

Заключение отвечает на цель и задачи введения. Для каждой задачи определить: что сделано; каким evidence подтверждено; какое ограничение осталось. Указать фактические трудности разработки — например несовместимость transport bindings, восстановление UNKNOWN, cloud concurrency или дефект очереди — только если они действительно возникали, с объяснением принятого решения. До реализации эти примеры не записываются как пережитый опыт. [COURSE-2026, с. 13]

Исследовательский вывод может быть отрицательным: если полная политика не выигрывает у сильного baseline на заданной нагрузке, корректно описать workload, величину эффекта, uncertainty и причину границы применимости. Выполнение исследования оценивается по проверяемости метода, а не заранее обещанному улучшению. Не объявлять подпись доказательством честного GPU-расчёта, blob availability вечной, а локальную атомарность глобальным exactly-once.

### 23.3.6. Источники

Инженерный реестр S01–S36 и последующие источники из [20_SOURCES.md](docs/20_SOURCES.md) — каталог, удобный для разработки. В учебном отчёте используется собственная последовательная нумерация **по первому появлению ссылки в тексте**, арабские номера с точкой, абзацный отступ, ГОСТ Р 7.0.100-2018. [COURSE-2026, с. 13, 16]

Подготовить reference map:

| Поле | Смысл |
| --- | --- |
| `engineeringSourceId` | Стабильный S-ID либо COURSE-2026 из ТЗ |
| `reportReferenceNumber` | Номер после окончательной расстановки первого упоминания |
| `firstCitationSection` | Первая глава/абзац с этой ссылкой |
| `title` / `authorOrOrganization` | Фактические сведения первичного источника |
| `urlOrDoi` | Рабочий адрес, DOI либо адрес pinned source |
| `editionOrCommit` | Версия стандарта, дата публикации либо commit, если применимо |
| `accessDate` | Фактическая дата обращения, не автоматически текущая дата для непросмотренного материала |
| `claimSupported` | Конкретный факт, обосновываемый источником |

После перестановки разделов обновить номера во всём документе, captions и code discussion. Не оформлять неизвестного автора/год догадкой. Для официальных электронных материалов сверить оформление с актуальным образцом на странице [ГУАП для учебного процесса](https://guap.ru/c/regdocs/docs/uch). Библиография не должна содержать источники, которые нигде не используются, или ссылки, приписывающие документу собственное проектное решение.

### 23.3.7. Приложение с кодом

Код должен происходить из того же release commit, что и результаты/скриншоты, и быть содержательным. Документ критериев предлагает local/cloud DB connection, серверные маршруты и бизнес-логику, AI-вызов при наличии, нетривиальные визуальные механики. Обычная разметка и стилевые файлы не должны наполнять приложение. [COURSE-2026, с. 14]

План отбора:

| Приложение | Рекомендуемый материал | Что объясняет текст перед листингом |
| --- | --- | --- |
| А | Конфигурация local SQLite/PostgreSQL и remote cloud adapter, migrations/least-privilege setup без secrets | Разделение локальных и облачных данных, режим подключения, owner каждого хранилища |
| Б | JobDraft CRUD routes и publish transaction | Полный CRUD, revision checks, physical deletion mutable draft, immutable snapshot/outbox boundary |
| В | Protocol validation/strict codec либо проверка одного ключевого invariants | Почему одинаковое событие имеет устойчивую identity и почему неверное содержимое отвергается |
| Г | Consumer inbox/business/cursor transaction и recovery path | Что именно атомарно, когда отправляется ACK, почему повтор не создаёт второй локальный эффект |
| Д | Scheduler decision/replay и учёт попыток | Причины решений, bounded traversal, causal inputs и отсутствие повторного списания credits |
| Е | При необходимости cloud conflict/access path либо optional AI call | Доступ, revision/outage handling; AI только по фактической реализации |

Это проектный способ организовать материал, а не требование иметь именно шесть приложений. При необходимости объединить листинги так, чтобы приложение оставалось читаемым, а ссылки из текста — однозначными. На каждый excerpt записать repository-relative path, commit, named symbol и hash исходного файла. Можно дать короткий контекст и объяснение опущенной части; нельзя изменять содержательный код только в отчёте, создавая несовпадающую «красивую» версию.

Вместо паролей, private keys, API tokens, connection string credentials и session values использовать имена переменных окружения. Если исходный код действительно содержит секрет, сначала устранить утечку в проекте по процедуре, затем сформировать excerpt. Простая ретушь скриншота не исправляет секрет в repository.

## 23.4. Точные правила оформления

Нормативные параметры взяты из COURSE-2026, с. 15–17. Основной размер **12 пт** соответствует фактическому DOCX-образцу, предоставленному владельцем 30.11.2026, и нормативному минимуму. Это уточнение оформления заменяет прежний проектный default 14 пт. Markdown не гарантирует эти параметры; они задаются в styles редактируемого отчёта и проверяются после рендеринга.

| Параметр | Настройка итогового отчёта | Проверка |
| --- | --- | --- |
| Формат страницы | A4, если используется соответствующий официальный бланк; проверить итоговый export | Размер страниц и отсутствие случайных других форматов |
| Основной шрифт | Times New Roman, 12 пт по предоставленному образцу; минимум по критериям — 12 пт | Styles и выборочные абзацы каждой главы |
| Начертание и выравнивание | Основной текст без выделения, по ширине | Нет произвольного bold в теле, рваного левого/правого края |
| Абзацный отступ | Первая строка 1,25 см, единообразно | Настройка абзаца, не пробелы/табуляции |
| Межстрочный интервал | 1,5 | Styles, таблицы и вставки не должны случайно менять основной текст |
| Поля | Верх/низ 20 мм, слева 30 мм, справа 15 мм | Параметры всех sections документа |
| Полужирное начертание | Заголовки разделов/подразделов; заголовок приложения по правилу ниже | Не выделять им весь важный текст |
| Структурные заголовки | СОДЕРЖАНИЕ, ВВЕДЕНИЕ, ЗАКЛЮЧЕНИЕ, СПИСОК ИСПОЛЬЗОВАННЫХ ИСТОЧНИКОВ, ПРИЛОЖЕНИЕ — по центру, прописными, без точки/подчёркивания | Style + rendered output |
| Начало структурных элементов | Каждый элемент и каждый основной раздел — с новой страницы | Page break before в styles либо корректный явный разрыв |
| Введение и заключение | Без номера раздела | TOC и текст согласованы |
| Нумерация разделов | 1, 2, 3; подразделы 1.1, 1.2, 2.1; точка после номера не ставится | Не использовать ручное смешение нумерации |
| Заголовки разделов | С абзацного отступа, с прописной буквы, полужирные, без конечной точки | Проверить длинные переносы и связь с последующим текстом |
| Нумерация страниц | Сквозная арабская, внизу по центру, без точки | Не начинается заново после разделов |
| Титульный лист | Входит в общий счёт, номер не напечатан | Следующая страница имеет корректный номер |
| Рисунки | Сквозная арабская нумерация вне приложений; caption под рисунком по центру: «Рисунок 1 — Наименование» | Ссылка в тексте и читаемая подпись на той же странице |
| Таблицы | Сквозная арабская нумерация вне приложений; caption сверху слева без отступа: «Таблица 1 — Наименование» | Ссылка в тексте, шапка/значения читаемы |
| Ссылки на изображения/таблицы | Обязательны для каждого элемента | Нет несвязанных декоративных screenshots |
| Источники | Порядок первого упоминания, арабский номер с точкой, абзацный отступ, ГОСТ Р 7.0.100-2018 | Full reference consistency review |
| Приложения | После списка источников, каждое с новой страницы; слово ПРИЛОЖЕНИЕ и буква; заголовок по центру, с прописной, полужирный, без точки | Нет смешения латинских имен инженерных файлов с буквами учебного приложения |
| Буквы приложений | Кириллица с А; не использовать Ё, З, Й, О, Ч, Ъ, Ы, Ь | А, Б, В… по допустимой последовательности |

Код и сложные таблицы нельзя делать нечитабельными уменьшением шрифта ниже 12 пт ради количества страниц. Для листингов проект по умолчанию использует разрешённый размер 12 пт с проверкой читаемости; специфическая другая гарнитура требует применимого реального указания к оформлению. Предпочтительно сократить excerpt до содержательной функции или перенести широкую таблицу, сохранив понятность.

Документ критериев не задаёт обязательное число страниц, процент оригинальности, число слайдов, длительность выступления или печать в конкретном переплёте. Такие значения нельзя приписывать кафедре. Если преподаватель задаст дополнительные фактические требования, они фиксируются отдельно с источником и датой, затем включаются в checklist.

## 23.5. Процесс подготовки отчёта

### Этап R0. Зафиксировать входные данные

Собрать course metadata, подходящий официальный бланк, согласованную тему, структуру отчёта, rubric и перечень будущих доказательств. Создать рабочий документ с heading styles и auto TOC. Создать screenshot/evidence index по приложению F. Не заполнять будущие результаты фактическими числами из NFR targets.

### Этап R1. Писать анализ и проектирование параллельно разработке

Вести ссылки на первичные источники и reference map с первого абзаца. Обновлять схемы из migrations и UML вместе с интерфейсами. Раздел проектирования может описывать принятое решение до полной реализации, но рабочая версия помечает неподтверждённые реализации. После завершения release нужно устранить расхождение между проектом и фактическим результатом, честно описав изменения.

### Этап R2. Заморозить release для иллюстраций и экспериментов

Зафиксировать commit, build, config, deployment, chain/fork, cloud project reference без secrets, roles и seed. Выполнить технические gates. Развести happy-path fixtures, conflict/gap fixtures и research namespaces, чтобы одна демонстрация не повреждала другую. Сохранить предварительное evidence до создания иллюстраций; нельзя рисовать значения на screenshot вручную.

### Этап R3. Снять пользовательские сценарии

Пройти каждый шаг главы 3 на реальном UI. Снимок делается после соответствующего действия и содержит достаточный контекст: screen title, relevant fields, result/error и environment label. Лишние персональные данные скрываются до съёмки применением учебных аккаунтов. Секретные поля не раскрывать. Для двух устройств отдельно фиксируются device/browser, record ID и revision; технический URL с credentials на screenshot отсутствует.

Сохранять оригинальные изображения. Если нужен crop для читаемости, хранить производную версию и связь с исходником; нельзя менять смысл, подставлять успех, убирать error или дорисовывать результаты. Не создавать «скриншоты реализованного приложения» с помощью генерации изображений.

### Этап R4. Собрать пользовательскую инструкцию

Добавить текст к каждому реальному шагу, проверить логическую последовательность, числа/labels/error codes и роли. Составить screen coverage: каждый реализованный route и ключевой control должны быть описаны или явно отнесены к техническому приложению с объяснением. Проверить, что глава 3 действительно основная по объёму, измерив её после верстки; не увеличивать объём бессодержательными дублирующими кадрами.

### Этап R5. Вставить результаты, заключение и код

Использовать только фактические benchmark outputs и assertions. Вставить сравнение с оговорками cohort/coverage/source mode, отдельные ограничения и отрицательные результаты. Сформировать goal-to-result matrix и заключение. Из frozen commit извлечь code appendix, проверить checksum/path/symbol и redaction. После каждой модификации файла кода повторно согласовать excerpt либо сохранить старый release как источник отчёта.

### Этап R6. Выполнить содержательную проверку

Проверяющий, не писавший инструкцию, выполняет основные journeys. Сверяет критерии с матрицей22, figures с evidence, technical claims с docs, references с источниками, code с release. Все FAIL/BLOCKED фиксируются; отсутствие external credentials не превращается в «сервис работает». Сначала устраняются ошибки содержания, затем финальная верстка.

### Этап R7. Проверить рендер и навигацию документа

Обновить TOC/cross-references, экспортировать итоговый PDF, просмотреть **все страницы**. Проверить поля, шрифты, page numbering, headings, captions, переносы таблиц, читаемость кода/диаграмм и отсутствие пустых служебных страниц. Пройти кликабельное содержание в том формате, который будет передан. После исправления документа снова экспортировать и проверить затронутые страницы и номера, а не оставлять прежний PDF рядом с новым DOCX.

### Этап R8. Зафиксировать submission candidate

Сохранить commit/build/evidence hash, checksum отчёта и презентации, выполненные T-COURSE, unresolved limitations, дату review. Финальный файл не содержит комментариев редактора, скрытых секретов, placeholder `TODO`, черновых инструкций автору или ложной отметки «защищено». Замечания, которые действительно являются ограничениями проекта, из текста не удаляются ради внешнего вида.

### Этап R9. Подать и сохранить подтверждение

Обучающийся загружает отчёт в установленное место и записывается/является на защиту по фактическим правилам. После загрузки сохранить подтверждение времени, имени и checksum поданного файла; проверить, что открывается именно финальная версия. После защиты зафиксировать замечания и фактические дальнейшие действия. Наличие подготовленного файла не является доказательством подачи.

## 23.6. Презентация и рассказ

Доклад демонстрирует анализ области, архитектуру/проектирование и реализованные функции. Вопросы задают преподаватель и другие обучающиеся; преподаватель может потребовать открыть проект и показать конкретную функцию вживую. [COURSE-2026, с. 19]

Ниже — проектный план повествования, не установленное кафедрой число слайдов:

| Блок | Главный тезис | Материал для подтверждения |
| --- | --- | --- |
| Тема, цель и проблема | Что пользователь делает и почему существующего решения недостаточно в заданных условиях | Чёткая задача, brief use case |
| Аналоги и собственный вклад | Какие идеи уже существуют и что именно проверяется в BlobBus | Матрица BAM/Blobscan/OP Stack и исследовательский prior art |
| Пользовательский процесс | Черновик задания → публикация → наблюдение → применение | Несколько реальных UI кадров или переход в live demo |
| Архитектура и UML | Кто владеет данными и кто кому доверяет | Compact architecture/class/sequence |
| Local и cloud DB | Что изменяется локально, что разделяется между устройствами и почему | CRUD flow, schema fragment, два устройства |
| Проверяемость и надёжность | Подпись, immutable identity, finality, availability, lane, inbox | Один наглядный event detail и crash/recovery evidence |
| Scheduler | На каких наблюдаемых входах принимается решение | Decision trace с cost/deadline/fairness пояснением |
| Методика экспериментов | Почему сравнение честное и воспроизводимое | Frozen presets, workload/seeds, cohort и metrics |
| Фактические результаты | Где есть выигрыш/проигрыш, uncertainty и ограничения | Реальные графики/таблицы с run IDs и units |
| Качество реализации | Что проверено, какие сбои покрыты и где остались границы | Сводка gates, local/cloud/UI/DR tests |
| Демонстрация и вопросы | Умение показать функцию по запросу | Runnable стенд и краткий demo script |
| Заключение | Какие задачи выполнены и дальнейшее развитие | Goal-to-result matrix и честные limitations |

На слайде с результатом указать mode: simulation, local chain или выбранная testnet; не называть модельную экономию mainnet измерением. Подписи осей, единицы и baseline должны оставаться читаемыми без увеличения. Не выводить весь код на проектор; достаточно небольшой функции/схемы с объяснением, полный excerpt есть в отчёте.

Проверить доклад по трём уровням глубины: объяснение для слушателя без знания Ethereum; техническое обоснование архитектуры; точный ответ на один выбранный edge case. Временной бюджет репетиции устанавливается после фактической информации о регламенте, а не выдумывается как требование критериев.

## 23.7. Сценарий живой демонстрации

| Фаза | Действия | Что должен увидеть проверяющий | Резерв при сбое |
| --- | --- | --- | --- |
| D0. Контекст | Открыть release/deployment banner, войти учебной ролью | Какая версия, среда, сеть и роль используются | Показать manifest; не менять сеть молча |
| D1. Навигация | Меню → Jobs → карточка → Streams → Events → Benchmark Lab → Workspace | Самостоятельные связанные экраны, а не набор модалок | Список маршрутов и записанная навигация как дополнительный материал |
| D2. Local CRUD | Создать draft, refresh/read, изменить, refresh/read, удалить | Все четыре операции через UI и persistence | Если backend неисправен, фиксировать FAIL; видео объясняет прежний run, не подменяет live success |
| D3. Publication boundary | Другой draft опубликовать, открыть event reference, проверить lock edit/delete | Превращение mutable черновика в immutable event snapshot | Заранее созданный подтверждённый пример с видимой датой; текущий остаётся честно pending |
| D4. Cloud | На устройстве A изменить общую запись; на B обновить и увидеть новую revision | Реальная remote DB и межустройственная видимость | Устранить связь; при outage показывать честный статус и сохранённое доказательство предыдущего теста |
| D5. Надёжность | Открыть отдельный gap/conflict fixture и показать разрешённое recovery action | Нет unsafe SKIP; delivery/finality/availability не смешаны | Готовый сценарий с раздельным namespace, без загрязнения happy path |
| D6. Исследование | Открыть готовый run и raw export; при допустимом времени выполнить ограниченный запуск | Сильные baselines, actual results, воспроизводимость | Готовый immutable evidence package того же release |
| D7. Завершение | Ответить на вопросы и выйти | Умение объяснить решения и сохранение безопасного состояния | Runbook доступен локально |

Выполнять демонстрацию только на учебных данных и разрешённых funded/test environments с ограниченным бюджетом. Проверка расходов и credentials — существующее правило проекта, а не дополнительное учебное разрешение. Не запускать длительную нагрузочную кампанию случайно на защите; показывать заранее полученные полные результаты и ограниченный воспроизводимый example run.

Короткое видео при подготовке должно показывать реально работающий release, его дату и environment, а не монтаж прототипа в видимость законченного продукта. Сохранять исходный run/video manifest. Если live окружение недоступно, сообщить конкретную причину; запись не делает текущую недоступность PASS.

## 23.8. Подготовка ответов на вопросы

| Вопрос | Минимальное содержание обоснованного ответа | Где искать доказательство |
| --- | --- | --- |
| Какую прикладную задачу решает система? | Процесс заданий, проверяемые события, независимое чтение, управление/исследование публикации | Scope, введение, user guide |
| Чем работа отличается от BAM? | Базовая идея существует; конкретные отличия BB-1, scheduler/delivery/research, отсутствие полной wire compatibility | docs/00/03/13/20 |
| Почему Blobscan и OP Stack названы аналогами? | Разное назначение, сравниваются конкретные смежные функции, а не эквивалентные продукты | Матрица раздела 1 |
| Где выполнен полный CRUD? | JobDraft в локальной SQLite через UI/API; physical DELETE до publish, immutable snapshot после | docs/24, SC-009…SC-017 |
| Какая БД облачная и почему это не blockchain? | Remote Supabase PostgreSQL хранит shared application records; видимость на другом устройстве подтверждена | Cloud evidence, SC-027…SC-031 |
| Почему нельзя удалить опубликованное событие? | Identity/signature/history и доказательства доставки; изменяемая стадия заканчивается до publish | Protocol/data invariants |
| Что делает подпись? | Подтверждает происхождение и неизменность подписанных данных в domain, не истинность GPU-работы | EIP-712 spec и verifier tests |
| Почему accepted, included и finalized различаются? | Durable admission, сетевое включение и финальный consensus state — разные события | API и event/occurrence states |
| Что произойдёт при потере ACK? | Локальная inbox/business/cursor транзакция уже выполнена; повтор обнаруживается; сетевой ACK после commit | Crash test evidence |
| Почему нельзя skip gap? | Иначе нарушается непрерывный lane и доказуемая последовательность; нужны predecessor/recovery | Reader/consumer invariants |
| Как обрабатывается timeout отправки? | Signed raw tx persisted; UNKNOWN reconcile; отсутствие ответа не означает отсутствие публикации | Nonce/attempt tests |
| Что происходит при cloud outage? | Явная ошибка cloud edit, сохранение безопасного draft, локальный основной pipeline сохраняет свою семантику | Cloud outage test |
| Что доказывают две UML-модели? | Одна описывает структуру/связи, другая последовательность/atomic boundary; обе согласованы с кодом | Appendix E и report diagrams |
| Почему сравнение scheduler честное? | Общий codec/admission/resources, фиксированные presets, workloads/seeds, held-out, все расходы/rejections/coverage | Research manifest/raw outputs |
| Что если политика проиграла baseline? | Это допустимый исследовательский результат; вывод ограничен измеренной областью | Реальные результаты и uncertainty |
| Используется ли обученный AI? | Только при фактическом optional module; EWMA/DRR/EDF — иные алгоритмы; модель не меняет protocol truth | AI integration evidence либо честное «не реализовано» |
| Что означает exactly-once в проекте? | Локальная транзакционная граница consumer; внешний side effect требует idempotency downstream | Delivery spec и tests |
| Можно ли всё восстановить без publisher DB? | Да в заявленном проверенном диапазоне при наличии archive/network data и разрешённых anchors; границы точно указаны | Independent restore evidence |

Ответ должен соответствовать тому, что действительно реализовано. Если компонент ещё отсутствует или измерение не выполнено, назвать это прямо и не подменять объяснение вымышленным протоколом испытания.

## 23.9. Календарь и фактическая сдача

Критерии устанавливают начало защит **1 декабря**, запись обучающихся заранее через Яндекс-таблицу, не более 10 человек в день, проведение до зачётной недели включительно и предельную загрузку отчёта в зачётную неделю. Конкретные даты зачётной недели, личный слот и ссылка таблицы в исходном PDF не указаны. [COURSE-2026, с. 18–19]

Внутренний план строится назад от подтверждённого слота:

1. Зафиксировать реальную тему, слот, deadline и способ подачи.
2. До съёмки screenshots завершить соответствующие функции и стабилизировать release.
3. До финальной верстки закрыть содержательный review и результаты исследования.
4. До подачи выполнить постраничную проверку, checksum freeze и репетицию.
5. Подать правильную версию, сохранить подтверждение, повторно проверить доступность стенда и cloud данных.
6. Провести защиту, сохранить замечания и выполнить требуемые исправления с новой версией и честной историей.

Эти зависимости не обещают конкретное число дней на полный R1. Оценки разработки сохраняются в docs/17 и уточняются по реальному прогрессу. Резервная защита ограничивает итог **89 баллами**; несвоевременная подача/защита ведёт к академической задолженности в порядке, описанном критериями. Это организационные ограничения, а не причина объявлять незавершённый проект выполненным. [COURSE-2026, с. 18–21]

## 23.10. Итоговый чек-лист передачи

| Проверка | Что должно быть доступно | Исходный статус |
| --- | --- | --- |
| R1 | G0–G8, обязательные P0/P1, actual release manifest | NOT_RUN |
| Учебное соответствие | Все 12 строк rubric и T-COURSE-001…012 | NOT_RUN |
| Данные | UI CRUD local DB; cloud visibility на двух устройствах; immutable history protected | NOT_RUN |
| Модели | Class и sequence UML, объяснения, readable exports | PLANNED |
| Отчёт | Девять элементов, глава 3 основная по объёму, каждый шаг со screenshot | PLANNED |
| Оформление | Официальный title, auto clickable TOC, параметры с. 15–17, весь PDF просмотрен | PLANNED |
| Источники и код | Reference map, ГОСТ entries, excerpts из release без secrets | PLANNED |
| Презентация | Фактические результаты и ограничения, читаемые figures | PLANNED |
| Демонстрация | Clean launch, учебные аккаунты, два устройства, безопасные fixtures | NOT_RUN |
| Репетиция | Record с вопросами, временем и исправленными проблемами | NOT_RUN |
| Подача | Реальное подтверждение загрузки правильного файла | NOT_DONE |
| Защита | Фактическая дата, замечания и результат преподавателя | NOT_DONE |

Изменение статуса выполняется только после действия и ссылки на evidence. Этот checklist проверяет полноту подготовки, но не присваивает баллы и не заменяет решение преподавателя.



---

<a id="chapter-26"></a>

# 24. Прикладной контур: задания, локальный CRUD и облачное рабочее пространство

*Модульный источник: [docs/24_LOCAL_CRUD_AND_CLOUD.md](docs/24_LOCAL_CRUD_AND_CLOUD.md).*


**Версия 1.1.0. Статус: нормативное задание на разработку, реализация и испытания ещё не выполнены.** Глава дополняет полный R1; все исходные требования протокола, scheduler, восстановления, безопасности и исследований сохраняются. Новые функции обязательны P1 для поставки, адаптированной к курсовой. Основание: [COURSE-2026, с. 7–9, 12–13, 20] в [реестре источников](docs/20_SOURCES.md).

## 24.1. Назначение и выбранные решения

Пользователь должен управлять реальными демонстрационными заданиями, наблюдать их публикацию через BlobBus, проверять историю и совместно исследовать её с другого устройства. Поэтому добавляются два согласованных прикладных контура:

1. **Локальный JobDraft** — черновик задания в SQLite demo-producer. До выпуска события пользователь выполняет полный CRUD. Публикация атомарно превращает выбранную редакцию в неизменяемые business/outbox данные. Работа с черновиком не требует облака.
2. **Общее сетевое рабочее пространство** — PostgreSQL для профилей, участников, сохранённых представлений Explorer/Benchmark и заметок. Размещение допускается у провайдера или на собственном серверном узле. BFF получает доступ по TLS; браузеры работают через HTTPS-приложение. Сохранённое изменение читается вторым устройством из той же серверной БД.

Эти функции связаны с основной задачей системы. Черновик управляет источником JobCreated, а совместные представления и заметки помогают разбирать результаты и аномалии. Заметка не устанавливает VALID/FINALIZED, не изменяет payload и не заменяет доказательства reader. Ethereum, RPC и S3 остаются своими компонентами и не засчитываются как облачная прикладная БД.

Reference provider — **Supabase hosted PostgreSQL**; это вариант размещения, а не обязательный поставщик. Поддерживается также собственный PostgreSQL на сервере приложения. Используется SQL-подключение постоянного серверного BFF, без Supabase Auth/Data API/Realtime как обязательных зависимостей. Две вкладки на одном физическом устройстве подтверждают только изоляцию сессий. Сервер и БД на машине A плюс обращение через продуктовый UI с машины B составляют допустимый двухмашинный стенд курсовой. Третий узел и платный managed provider не требуются. При размещении у провайдера его версия, endpoint и ограничения фиксируются при развёртывании. Возможности SQL-подключения, TLS и RLS описаны в [S38–S39](docs/20_SOURCES.md). Дальнейшие численные ограничения — решения проекта, не лимиты Supabase.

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

Для постоянного BFF выбрать direct SQL connection при доступном network family или session pooler, зафиксированный квалификацией провайдера. Настроить verification CA и hostname эквивалентно verify-full; `rejectUnauthorized:false` и silent downgrade plaintext запрещены. Конкретные driver options сверяются с pinned Node/Postgres driver и положительным/отрицательным TLS тестом. Runtime role пароли, migration DSN и trusted CA доступны только server secrets; не в NEXT_PUBLIC, JS bundle, screenshots, manifests или ZIP отчёта. [S38–S39](docs/20_SOURCES.md) объясняют различие TLS encryption и проверки сервера.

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


---

<a id="chapter-27"></a>

# Основная ветка BlobBus: реализация, проверка и оставшиеся условия R1

*Модульный источник: [docs/MAIN_IMPLEMENTATION_2026-11-30.md](docs/MAIN_IMPLEMENTATION_2026-11-30.md).*


Дата: 30 ноября 2026 года. Рабочая ветка — `main`. Это инженерный отчёт о фактическом коде и выполненных проверках. Он не заменяет нормативное ТЗ, независимую подписанную приёмку или учебную пояснительную записку.

## 1. Результат и границы

Обнаруженные при аудите исправимые пробелы реализации закрыты. Основная ветка включает работающий прикладной интерфейс курсовой, исправленный полный планировщик, возобновляемое исследование, сетевые comparator-механизмы, operator CLI, защищённую наблюдаемость, полное восстановление и репетицию обновления. Изменения проверены на настоящих локальных PostgreSQL/SQLite, через HTTP/BFF/CLI и браузер.

**Полный R1 ещё не принят.** Недоступные либо непройденные условия сохранены явно: живая EL/CL/S3 квалификация, эталонный хост, полная исследовательская матрица, блокирующие findings контейнеров и внешняя доверенная приёмка. Код, локальный PASS, исторический сетевой результат и внешний факт имеют разные статусы.

Сохранена ветка `coursework/operations-desk` на `4f5266fbf47dc482988b6b5f3cfca4c20089f26e`. Её отчёт, презентация и исходные свидетельства не обновляются задним числом результатами новой main. Исходная main восстановлена по настоящим refs пользовательского архива; происхождение находится в [branch-origin.json](infra/evidence/main-continuation-2026-11-30/branch-origin.json).

Полный состав проверен по 88 обязательным задачам и 314 нормативным требованиям. P2 BB-201–209 остаётся отдельно отложенным объёмом исходного ТЗ. [Реестр задач](R1_STATUS.md), [машиночитаемые статусы](infra/evidence/main-continuation-2026-11-30/work-items.json), [карта реализации](infra/evidence/main-continuation-2026-11-30/implementation-map.json) и [обратная трассировка](infra/evidence/main-continuation-2026-11-30/requirement-trace.json) позволяют проверить каждый пункт. Обратная трассировка сама не присваивает требованию PASS.

## 2. Планировщик и долговременная очередь

SQL discovery теперь распределяет выборку по производителям. Разделение одного producer на множество streams не скрывает соседних производителей и не добавляет ему квант DRR. Проверены split/unsplit варианты, несколько производителей с различными весами и пересечение границы страницы в 128 производителей. Cursor продолжает обход с фактически следующего производителя; ограниченная страница не считается новым раундом обслуживания.

Обход раскрывает ограниченное количество голов потоков и кандидатов. Запрос для отложенной головы использует индексированный поиск, а не длинный агрегат по очереди. Сохраняются credits, round, cursor, deadline propagation, минимальная normal reserve и byte buckets срочного класса. Пустой план, WAIT или проигрыш CAS не списывают обслуживание повторно.

Новый regression BB-046 проверяет настоящий PostgreSQL и новый процесс: concurrent duplicate списывает tokens один раз; отдельные floods достигают producer/global limits; обычный класс продолжает работать при исчерпанной срочной квоте; restart не сбрасывает ограничения; частичный refill недостаточен, полный ограничен одним burst, обратное движение часов не создаёт лишний бюджет.

В исследовательских baseline-планировщиках исправлены два существенных дефекта. Prefix одной lane останавливается на первой delayed/non-QUEUED записи и не перескакивает к потомку. Ограничение выборки согласовано с `MAX_RECORDS=256` и точным ABI cap; прежний искусственный предел 128 больше не обрезает допустимый пакет. Проверены 181 настоящее admitted событие, пакет из 180 записей размером 126944 ABI bytes, frozen W4 с 119 heads для всех восьми алгоритмов и отдельный 400-head stress. Последний не выдаётся за исходную W4 матрицу.

Реализация: `packages/scheduler`, `apps/publisher/src/{producer-discovery,queue-plan,fair-state,research-comparator,discovery-metrics}.ts`. [Подробный аудит и доказательства](infra/evidence/main-scheduler-2026-11-30/README.md).

## 3. Исследование и достоверность сравнения

Исполняемый workflow проходит training → sealing selection → held-out → independent replay → immutable receipt → analysis. Кампания регенерирует точную матрицу, проверяет runtime/lockfile pins и сохраняет незавершённые попытки. Подмена журнала, selection либо сборки отклоняется. Совпавшие default/selected параметры имеют явную ссылку на один результат; отличающиеся исполняются отдельно. Добавлена совместимость selected journal suffix как в Python export, так и в Node analysis API.

Сохранены исходные frozen protocol bytes. Экспорт прежних опубликованных benchmark ZIP воспроизводит прежние SHA-256; новые portable экспорты используют отдельный актуальный путь. Исправление не переписало старые артефакты в новый формат.

Для приватного B0–B7 сравнения используется общий production admission, codec, KZG, gas estimation, nonce/budget ledger и signing. Profile привязывается к disposable context; смена algorithm/runtime/payer после привязки отклоняется. Нормализованный SQLite journal хранит immutable inputs, outcomes, UNKNOWN, receipts и progress отдельно, поэтому каждый запрос не перезаписывает весь workload. Worker сохраняет исходный горизонт, generation fencing и курсоры подготовки/возобновления.

Incremental observer читает новые блоки и страницы Reader, сохраняет canonical/finality anchors и обрабатывает reorg атомарно с journal. Поздний duplicate не переносит исходное событие из warmup в steady cohort: используется первое предложение. Auditor проверяет уникальность canonical transactions, точную неотрицательную арифметику расходов, membership событий и ссылку finalized результата на успешную finalized receipt. W6 сохраняет реальные неправильные запросы; W7 имеет loopback proxy и закреплённый controller для наблюдаемого отказа, потери ответа после принятия и reorg. Наличие этих механизмов не означает состоявшуюся live campaign.

Свежий core slice содержит 5 training и 20 held-out групп, только одну из 150 нормативных core-ячеек. Все 25 групп проверены. В этом срезе финансовые обязательства остаются `UNRESOLVED`: исходные 600 секунд drain короче ожидания финальности frozen модели. Ни для одного из восьми методов не получена eligible training configuration; defaults использованы явно, без объявления их улучшенными подбором. Денежная экономия и денежные интервалы не определены.

Отдельный diagnostic variant run исполняет все 49 строк и 24 experiment IDs в объявленном ограниченном scope. Полный план содержит 5024 группы; его preflight сохраняет `BLOCKED_RESOURCE`, фактическое свободное место и оценку хранения с `estimateIsBound=false`. Уменьшенный срез не переименован в полный G7.

[Итог исследования и точные hashes](docs/RESEARCH_R1_STATUS_2026-11-30.md) · [Исполнение кампаний](apps/benchmark-runner/CAMPAIGNS.md) · [Приватное сетевое сравнение](apps/benchmark-runner/NETWORK_COMPARISON.md).

## 4. Операции, nonce и безопасное продолжение

Operator CLI выполняет реальные status/diagnostics, pause/resume, attempt inspect/reconcile, policy activation, credential revoke, Reader rescan/GAP, archive retry, backup/restore и независимый rebuild. Команды используют текущую авторизацию BFF, CSRF, actor/app binding, revision CAS, устойчивый idempotency intent и проверяемые receipts. План не является разрешением обойти актуальные права.

RB-02 получил полный путь fee-only replacement: preview сохраняет исходную попытку, nonce, caps, budget/policy revisions, quote/head и срок действия. Apply перепроверяет все условия под sender lease. Новая PREPARED generation, разница reserve и completion receipt фиксируются одной транзакцией. Исходные gasLimit, destination, value, payload/blob, event set и signed bytes сохраняются; старые hashes lineage не удаляются. UNKNOWN, устаревшая quote, policy/budget conflict и недостаток средств остаются явными препятствиями.

Проверен именно CLI → BFF → SDK → publisher worker → PostgreSQL, включая конкурентные идемпотентные запросы, отозванную сессию, чужой app, stale revisions и подменённый plan. PREPARED означает сохранённую новую попытку; подтверждение цепью показывается отдельно. Стандартный fee bump не является гарантией принятия узлом с неизвестной custom txpool policy.

[Operator CLI](docs/operations/OPERATOR_CLI.md) · [Nonce/replacement](docs/operations/NONCE_REPLACEMENT.md) · [Runbooks RB-01–RB-14](docs/15_RUNBOOKS.md).

## 5. Резервная копия и независимое восстановление

Полный backup охватывает publisher/reader/control PostgreSQL, две локальные SQLite, закреплённую конфигурацию и все защищённые raw blob references. Snapshot PostgreSQL согласуется через writer barrier; длительное копирование blob выполняется после освобождения блокировки. Encrypted bundle проверяет SHA-256, AES-GCM, immutable inventory и KZG. Failures не публикуются как готовая резервная копия.

Restore создаёт новый target, сохраняет исторический append-only migration ledger и сообщает `migrationRequirements`. Он оставляет остановленный кластер с deny-all доступом. Существующий target не перезаписывается; потерянная operation receipt приводит к расследованию, а не повторной разрушительной операции.

Дополнительная проверка восстанавливает producer history через настоящий `ProducerStore` и consumer business projection через настоящий handler в отдельных SQLite. Проверяются signatures/digests, contiguous outbox/inbox, lane heads, business state, signed checkpoint bounds и соответствие Reader ACK/localCommitId. Уже применённый consumer prefix может опережать подтверждённый ACK только как явно перечисленная безопасная redelivery. Reader-ahead, unsettled external effects и неизвестные producer direct families не маскируются успешным результатом.

Независимый Reader rebuild создаёт отдельный Reader-only PostgreSQL без publisher/control namespaces, использует ограниченную runtime role и обычную scan/retrieve/verify/project/checkpoint pipeline. Результат содержит canonical range либо requested signed prefixes. Без checkpoint set значение `signedPrefixCompleteness=NOT_VERIFIED` сохраняется даже при успешном range scan. Streaming compare записывает полный ADDED/REMOVED/CHANGED diff; ограничивается только отображаемая выборка.

[Полный backup](docs/operations/FULL_BACKUP.md) · [Reader recovery](docs/operations/READER_RECOVERY.md) · [Финальная native qualification](infra/evidence/main-operations-2026-11-30/README.md).

## 6. Репетиция обновления и наблюдаемость

Native release-transition exercise использует закреплённые исторические модули `78ee25a`, настоящие старые HTTP/dispatch процессы, текущее приложение и реальные PostgreSQL/CLI/BFF. HTTP fixture принимает signed bytes и обрывает ответ: сохраняется UNKNOWN. Затем выполняются pause, encrypted backup, independent restore, append-only upgrade и отказ старого binary на несовместимой схеме. Новый runtime выполняет reconciliation и guarded resume.

Подтверждены один send, прежний nonce 0, следующий nonce 1, неизменные signed bytes/IDs и сохранённые старые ledger entries. Старые modules используют текущие исправленные внешние зависимости; отличия Fastify/AJV раскрыты в отчёте. Controlled HTTP peer не выдаётся за настоящий Ethereum client.

В этом же упражнении production `/metrics` требует авторизацию, показывает `UNKNOWN_NONCE`, затем снимает тревогу после реального CLI reconciliation. Добавлены bounded labels, предел cardinality, structured redacted logs, W3C trace context, backup-age/availability/finality/GAP/nonce alerts и Prometheus examples. Неудачный scrape даёт ошибку, а отсутствие наблюдения не превращается в здоровый ноль.

Исправлен подтверждённый дефект sink: ошибка обработчика логирования больше не меняет результат успешной операции и не подменяет исходную бизнес-ошибку. Строгая проверка контекста сохранена. [Наблюдаемость](docs/operations/OBSERVABILITY.md) · [Обновление и откат](docs/operations/RELEASE_TRANSITION.md).

## 7. Фактические проверки

Основная сводная серия выполнена с неизменными исходниками до/после: [final-core-1/result.json](infra/evidence/main-verification-2026-11-30/final-core-1/result.json). Все 13 команд завершились exit 0.

| Область | Подтверждённый результат |
|---|---|
| Сборка, strict typecheck, ESLint | PASS всего workspace |
| Unit | 201 Node tests и 30 Python tests, включая selected/export/network regressions |
| Integration | 50 Node tests на отдельных настоящих PostgreSQL/SQLite fixtures |
| Contracts | 6 Foundry tests, включая 256 fuzz iterations; ABI и reference vectors согласованы |
| Replacement | Actual CLI/BFF/SDK/worker/PG, concurrency, immutable lineage, negative authorization и plan integrity PASS |
| Full backup | Полные verify/restore, raw blob protection и concurrent-writer snapshot assertions PASS |
| Demo | Реальный CRUD/publish и resume после потерянного ответа PASS |
| Security/release/course regression checks | 3 / 10 / 1 Python tests PASS; это не общий security или academic acceptance |
| Финальный source security scan | Trivy 0.76.2, 305 packages, 0 vulnerability findings и 0 secret findings; source inventory и база неизменны во время проверки |
| Browser | 6 полных suites PASS: Jobs, event content, shared workspace, первый администратор, потерянный setup response, research |
| Operator/recovery | 11/11 PASS на неизменном составе 1238 source/runtime files; полный policy browser включён |
| Property series | Шесть seeded серий сохранены; consumer state exercise содержит 1000 действий |

[Browser result и screenshots](infra/evidence/main-verification-2026-11-30/final-browser-1/result.json). Выполнены desktop/mobile journeys; визуально проверены основные экраны очереди и стадий доставки. Использован доступный Chromium 143.0.7499.0. Его результат не называется квалификацией Chromium 145, закреплённого Playwright.

[Финальный полный security scan](infra/evidence/main-security-2026-11-30/final-main-all-1/result.json) сохраняет source PASS отдельно от container FAILED/BLOCKED. Зафиксированы 441/75/145/9 HIGH/CRITICAL package/location findings в MinIO/Geth/PostgreSQL/Lighthouse и недоступный genesis-generator image. Копирование самого отчёта в Git происходит после scan; его исходный inventory не переименован в inventory будущего commit.

Сохранены и первоначальные отрицательные запуски: обнаруженная несовместимость historical export pin, исправленная TCP portability consumer restart и системные prerequisite failures. Они находятся в [prior-checks](infra/evidence/main-verification-2026-11-30/prior-checks/index.json), а не удалены из истории.

### Производительность: точная привязка к runtime

| Полный diagnostic run | Результат |
|---|---|
| Scheduler: 100000 настоящих signed admissions, 600 полных тактов | p95 75.655102 ms при target 100 ms; максимум 523 access-method tuples и 159 кандидатов; все persisted plans replayed |
| Scheduler process memory | Heap максимум 80.09 MiB, RSS 262.81 MiB |
| HTTP admission: 60 s warmup + 600 s measurement | 61440/61440 новых ACCEPTED, 102.4 events/s, server p95 6.538539 ms при target 250 ms |
| Admission completeness | 0 rejected, 0 unissued; все 67584 receipts с warmup совпали с предложенными IDs |

Оба полных измерения привязаны к runtime `eebc018facab8316050302ff20de7c7c5ce99989273c5d2e57acc0d0556aa35d`. После них изменён ровно один compiled файл из 191 — защита throwing logging sink. Сохранены старые bytes, diff и call-path audit: этот sink не вызывается в измерительных harnesses с отключённой tracing. Полные результаты не переименованы в измерения нового hash.

Финальный runtime — `a1a310f14b760b06b6489db0b3f0d510ddcc9387e687af3216b78a642fc98ee8`. На нём отдельные функциональные smoke сохранили 704 HTTP receipts и проверили scheduler replay/reservation для 400 событий/4 cold ticks. Cold-smoke p95 130.182 ms также сохранён; этот короткий запуск не закрывает 600-tick performance gate. [Точный delta и final verification](infra/evidence/main-scheduler-2026-11-30/final-runtime-verification.json).

Host имеет 9 наблюдаемых CPU; PostgreSQL полного запуска размещён на tmpfs, cgroup/SSD не подтверждены. Поэтому G6 reference-host acceptance остаётся BLOCKED. Счётчик discovery относится к access-method tuples; он не измеряет физические страницы или все внутренние B-tree comparisons.

## 8. Оставшиеся условия

| Условие | Фактическая причина и следующий шаг |
|---|---|
| Fresh EL/CL qualification | Нет Docker/приватного EL/CL стенда. На доступном стенде повторить M0, оба транспорта, UNKNOWN/reorg/finality и installed-release E2E. Исторические observations сохранены отдельно. |
| S3 qualification | Native MinIO не запускается: netlink `operation not permitted`; Docker также отсутствует. Нужны настоящий S3 backend и прежние conditional-write/outage/corruption/restore сценарии. |
| WAL fsync fault injection | `ptrace/PTRACE_TRACEME` запрещён окружением. Тест сохранён без обхода; остальные доступные crash/restart assertions выполнялись отдельно. |
| Reference-host NFR/DR | Нужен подтверждённый 4 vCPU / 8 GiB / SSD host и штатные полные NFR/DR команды. Текущие diagnostic результаты не изменяют нормативные thresholds. |
| Full G7 | Полная матрица превышает доступный диск; нужны ресурсы, gas calibration/live arms и независимое воспроизведение. В текущем slice экономия не определена. |
| Container security | Точные прежние digests и проверенные кандидаты имеют HIGH/CRITICAL findings; один registry input недоступен. Исправить/собрать образы, повторить scanner и затем настоящую client/fork qualification. |
| External release/academic facts | Trusted ACCEPT, owner handoff, реквизиты, репетиция, подача и защита не создаются автоматически исполнителем. |

Согласованная владельцем двухмашинная схема A (сервер и PostgreSQL) → B (клиент) принята. Третья машина и обязательный hosted provider не требуются. Это пользовательское свидетельство прежнего запуска, не новое физическое наблюдение текущей main.

## 9. Запуск и передача

Основные команды сохранены: `make setup`, `make start`, `make setup-code`, `make stop`, `make down`, `make check`, `make test`, `make demo`. Обычная остановка сохраняет данные. `pnpm ops` собирает необходимые Reader/Producer/Consumer dependencies перед запуском CLI; setup первого owner защищён серверным ключом, rate limit и текущим отсутствием owner. Публичная самостоятельная регистрация не добавлена.

Отдельные рабочие руководства содержат точные форматы приватных файлов, prerequisites и допустимые результаты. `demo:run --scenario outbox` подтверждает локальную долговременную публикацию; `happy-path` требует настоящего сквозного стека и независимого consumer outcome.

Полный source ZIP содержит Git tree с историей evidence и учебным комплектом; Git bundle сохраняет коммиты. Standalone runtime candidate содержит собственный `release.json`, build inventory, configuration, migrations, SBOM/licenses и явно перечисленные инженерные evidence. Academic entries имеют `sourceRevision=4f5266f`/`sourceBundle=preserved-coursework`. Точная привязка чистой сборки и окончательной проверки candidate фиксируется в сопроводительном delivery record; integrity-only не является подписанным R1 ACCEPT.

## 10. Проверка поставляемого кандидата

Из commit `c0f64e49fe51b77e957face29f78cdd66ce7a39c` выполнены чистая offline сборка и отдельная установка без Git history. Сборщик повторно установил оба frozen lockfile, собрал приложения, проверил реальный signature backend, переносимость Benchmark Lab exports, protocol vectors, контракт, SBOM и миграции в новых PostgreSQL/SQLite. Состав кандидата — 2151 files; verifier вернул `INTEGRITY_VERIFIED`.

На отдельной установке прошли actual production Next/BFF browser для desktop/mobile (44.138 s) и два full-backup/restore tests (10.414 s). Все 2138 установленных source/build files совпали с manifest до install, после него и после обоих exercises. [Полный dossier](infra/evidence/main-release-2026-11-30/README.md).

| Пин | Значение |
|---|---|
| Candidate source commit | `c0f64e49fe51b77e957face29f78cdd66ce7a39c` |
| `release.json` SHA-256 | `221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7` |
| Build SHA-256 | `c43849313086116155562f2ee6b7ced16adb9fe6223421b6de266b7c206d8894` |

Все 191 files финального NFR runtime `a1a310f…` также совпали с чистой сборкой. Это подтверждает происхождение поставляемого кода; полномасштабные timings сохраняют прежний measurement hash и ограничения reference host.

Последующий commit содержит этот отчёт, результаты установки и обновлённый список evidence. Runtime, dependencies, tests и нормативные требования после сборки не менялись. Source ZIP и Git bundle включают дополнительный документальный commit; бинарный кандидат закреплён за `c0f64e49`. Архивы снабжены отдельным `DELIVERY.json` и SHA256SUMS; Git bundle проверяется самостоятельным clone/fsck, source ZIP — сравнением каждого blob с Git, candidate archive — сравнением bytes с проверенным каталогом.

Общий R1 verifier корректно возвращает `BLOCKED`/exit 6: CI fixture profile не заменяет live deployment, отсутствуют trusted acceptance dossier/pin/signers. Автоматическая чистая установка на том же host не закрывает независимое воспроизведение другим инженером. Компилятор — Solidity 0.8.30 через solc-js wrapper; отдельно native ELF не квалифицировался.


---

<a id="chapter-28"></a>

# R1: исследовательская реализация, результаты и границы доказательств

*Модульный источник: [docs/RESEARCH_R1_STATUS_2026-11-30.md](docs/RESEARCH_R1_STATUS_2026-11-30.md).*


Дата: 30 ноября 2026 года. Ветка: `main`. Область: BB-052, BB-060–066, исследовательская часть BB-068; REQ-BENCH-001–008 и G7. Курсовой выпуск `4f5266f` и его пояснительная записка этим документом не заменяются.

## 1. Результат проверки

Реализован воспроизводимый путь `frozen inputs → training → sealed selection → held-out → independent replay → paired analysis`. Реализован отдельный приватный путь B0–B7 через настоящие publisher admission, codec/KZG, nonce, budget, signer и independent reader. Исправлены ошибки eligibility prefix, скрытый предел 128 записей в comparator, восстановление длинного network start, учёт reorg между отдельными RPC-чтениями и экспорт выбранных конфигураций.

Полная исследовательская приёмка **G7 остаётся BLOCKED**. Проверенный небольшой срез не покрывает 150 основных ячеек и всю матрицу ablations/faults. Полный запуск не прошёл ресурсный preflight. Новая сопоставленная локальная EL+CL серия, testnet серия и независимый повтор другим исполнителем на чистом стенде в этой работе не выполнены. Это отдельные ограничения результата, а не причины скрывать выполненные проверки.

Денежное преимущество BlobBus **не подтверждено**. Непогашенные reservations/provisional transactions не превращены в нулевые расходы. При `UNRESOLVED` парная разность полной стоимости и процент экономии остаются `null`. Отсутствие выигрыша либо отсутствие достаточного наблюдения допускается исходной методикой. См. [нормативные гипотезы и требования](docs/13_BENCHMARKS.md), [G7](docs/16_ACCEPTANCE.md) и [индекс новых доказательств](infra/evidence/main-research-2026-11-30/README.md).

## 2. Исследовательский вопрос и собственный вклад

BlobBus исследует инженерную комбинацию проверяемого обмена подписанными событиями, соблюдения lane prefix, справедливого обслуживания producer, ограниченного ожидания и выбора между calldata и одним blob. Значимость метода заключается в том, что решение об упаковке связано с конкретным проверяемым событием, его deadline, фактическим ABI-размером и общими ограничениями sender. Отдельный reader проверяет опубликованные данные, а consumer отвечает за локальное применение. Подпись producer сама по себе не доказывает выполнение вычисления; receipt и reader verification не доказывают business application.

EWMA, EDF, DRR, Ethereum blob и пакетирование не заявляются как новые мировые изобретения. Собственный вклад проекта — воспроизводимая реализация их согласованного применения в BB-1, протокол отказов и восстановления, измеримые границы выбора транспорта, открытая система сильных comparator и точный учёт неполных исходов. Сопоставление с опубликованными семействами BAM и AMFS является явно описанной адаптацией, а не утверждением совместимости с чужим протоколом. Основание и ограничения приведены в [главе 13](docs/13_BENCHMARKS.md), [ADR](docs/19_ADR.md) и [реестре источников](docs/20_SOURCES.md).

| Гипотеза | Что дают фактические материалы | Чего они не устанавливают |
|---|---|---|
| H1: снижение полной оплаченной стоимости при сопоставимом обслуживании | Работает точная receipt/model арифметика, присутствуют сильные B1/B4/B5 comparators, incomplete pairs сохраняются | Общую экономию: завершённых денежных пар недостаточно |
| H2: влияние EDF/DRR/reservation на задержки и справедливость | Проверены одинаковые EDF/DRR selections B5/B7; отдельные regression и диагностический срез дают измеримые различия задержек | Поведение всей матрицы hot producer, weights, saturation и всех payload sizes |
| H3: стоимость подписи, ABI, проверки и восстановления | Историческая калибровка реальных Electra receipts; реальные PG, signing и KZG проверки; NFR рассматривается отдельно | Универсальное распределение затрат по всем forks и reference hosts |
| H4: режимы проигрыша простым правилам | Сохранены adverse budget/sparse-tail/price-rise результаты, отказ отбора tuning и неполная финансовая финализация | Статистическое обобщение one-seed diagnostic ablations на произвольную нагрузку |

## 3. Неизменённый протокол и честная настройка

Исходные `SPEC_BASELINE.md`, главы 05/13/19/20, design/workloads/traces и calibration inputs не переписаны. SHA-256 замороженного индекса `apps/benchmark-runner/protocol/SHA256SUMS`:

```text
2bd751f7cea941c00552dc7dca9aefc2534b433074de6ae897582304037d08b4
```

Новый файл `protocol/r1-campaign-v1.json` определяет исполнение существующего исследования. Он не заменяет прежние bytes или их checksums. Каждая новая кампания сохраняет отдельные runtime, lockfile, Node, model, analysis, protocol и plan pins. Уже завершённые результаты не пересчитываются на изменённом runtime поверх прежних файлов.

Временные границы каждого основного прогона: 120 s warmup, затем 1800 s поступления измеряемой нагрузки, затем 600 s drain. Итого 2520 s модельного времени. Restart продолжает первоначальное окно. В исходной модели задержка finality равна 768 s; она больше drain. Поэтому последние включения могут остаться provisional даже при исправном отправителе. Увеличивать окно после просмотра результатов, чтобы получить удобную стоимость, недопустимо.

Training использует seeds 1001–1005, held-out — 2001–2020. Для каждой основной ячейки runner проверяет все пять training results независимым replay, повторно вычисляет selection и запечатывает общий `training-release.json` **до** первого held-out задания. Существующий неподтверждённый selection не считается доверенным только по hashes входов: выбранные настройки вычисляются заново. Held-out manifest содержит переносимый `training-selection.json` и его digest.

В диагностической ячейке все восемь policies получили `NO_ELIGIBLE_CONFIGURATION`: все пять training seeds оставались финансово незавершёнными. Протокол сохранил defaults; selected arms стали явными aliases тех же конфигураций. Это корректно исполненная отрицательная ветвь отбора. Называть такой результат успешной оптимизацией параметров нельзя.

## 4. Полнота и ресурсы

Полная simulation матрица содержит 150 основных ячеек; 750 training groups, 3000 held-out groups и 1274 research groups, всего **5024 группы запусков**. Группа включает соответствующие presets/configurations, поэтому число групп не является числом отдельных policy executions. План регенерируется и сверяется целиком: случайное удаление строки не превращает неполную матрицу в полную.

| Материал | Фактический охват | Допустимый вывод |
|---|---|---|
| Основной небольшой срез v4 | Одна ячейка W1-01/pseudorandom/medium; все 5 training и 20 held-out seeds, 25 verified groups и 290 policy results | Весь механизм selection/replay/statistics проходит на этой ячейке; охват 1/150 основных ячеек; все 290 финансовых результатов `UNRESOLVED` |
| Все experiments в диагностическом исполнении v4 | 49 verified groups; все 24 experiment IDs, включая reference; W6 duplicates 1%/10% и W7 fault scenarios | Исполнимость ветвей, сохранение отрицательных исходов, проверяемый replay; большинству variants назначен W1-01 diagnostic workload |
| Подписанный W4 regression | 2319 offered и admitted событий warmup; hot producer с 100 lanes плюс 19 обычных, всего 119 heads; все восемь selectors | Реальная frozen W4 topology не теряется; точные ABI bytes совпадают |
| Отдельный 400-head stress | FIFO/whole-group/score selectors, global lane uniqueness и invalid size guard | Дополнительная проверка границ, не новая W4 qualification |
| Полный план | Ресурсный preflight, без массового исполнения | `BLOCKED_RESOURCE`; исходная матрица сохранена |
| Новая реальная network matrix | 18 ячеек, 144 arms объявлены; измерительный запуск не состоялся | Реализован механизм подготовки, исполнения и аудита; network result не заявляется |

Нельзя сложить `25 + 49` и выдать это за 74 эквивалентные строки одной полной приёмочной кампании. У материалов разные scopes и часть входов; сравнение выполняется внутри собственного pinned плана. Финальные два среза используют один captured runtime v4. Исторические v1–v3 сохраняют собственные fingerprints и не объединяются с ним.

Финальный полный preflight v4 зафиксировал **6 506 315 776 свободных bytes** при оценке оставшихся retained inputs/journals **10 181 999 243 264 bytes** и наибольшего временного replay **14 156 824 576 bytes**. `estimateIsBound=false`: это консервативная модель хранения, а не обещание точного объёма. Даже аналитическая оценка одних payloads имеет порядок сотен GB; фактические входы не были усечены ради вместимости. Запуск запрещён до появления достаточного дискового бюджета. Первый исторический preflight с 9 425 874 944 свободными bytes тоже сохранён. Точная версия каждого плана, ресурсного preflight и retained outputs перечислена в evidence index.

У реальной сети собственная временная стоимость: 144 последовательных arms с неизменными окнами 2520 s требуют не менее 100,8 h только на наблюдение, без подготовки стека и preflight. Это расчёт по протоколу, а не измерение выполненной кампании. Выделенный payer, hard budgets, RPC/EL/CL, archive и независимый reader должны быть подготовлены отдельно.

## 5. Наблюдения небольшого среза

В каждой паре сравниваются одинаковый подписанный вход, seed, ресурсы и трасса. Денежные значения хранятся целыми wei; отношения и bootstrap вычисляются точными дробями. Используются 10 000 paired resamples, seed 73181 и 95% percentile intervals. Независимой единицей является seed внутри одной ячейки; один seed ablation не получает доверительный интервал.

В W1-01/pseudorandom/medium conditional accepted-to-RPC p95 у default B7 меньше, чем у default B5: медиана парной разности −31 155,5 ms, 95% paired interval [−32 286; −29 714] ms на 20 held-out seeds. Разница относится к этой лёгкой модели нагрузки и этому runtime; она не является гарантией сети или доказательством денежной экономии. Conditional p95 рассматривается вместе с offered/dispatched/finalized counts и censoring, поскольку он описывает только наблюдённые dispatch.

Для той же пары медиана разности deadline miss fraction равна нулю; интервал [0; 1/384]. Следовательно, даже видимое улучшение conditional latency не позволяет написать, что B7 строго улучшил все показатели. Полная разность стоимости и её интервал не определены: у всех 20 пар остаётся `UNRESOLVED`. Selected-minus-default в этом срезе равен нулю вследствие описанного отказа tuning, а не вследствие доказанной универсальной оптимальности defaults.

Численные JSON/Markdown отчёты содержат все 22 зарегистрированных contrasts, включая B0–B6 и selected/default, exact fractions, сырые пары, число определённых и неопределённых наблюдений. Из них не удалены неудобные seeds. У финального среза v4 runtime SHA `e483017511adf396b09bcf7a7f1cddc420789d121301b5dced01fdf1c4bd9e92`, а report SHA `1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5`. Все значения core metrics совпали с v3, но новый полный повтор сохранён отдельно. Остальные hashes и пути приведены в index.

## 6. Ablations, неблагоприятные режимы и faults

Диагностическая серия проверяет cost wait, EWMA alpha, guard, normal reservation, EDF-only/DRR-only, ошибочную per-lane fairness как negative control, forced blob/calldata, B6 prefix-size sensitivity и отключение archive verification только как диагностический вариант. Последний не считается эквивалентным безопасному reader и не получает полноценное экономическое сравнение.

Отдельно исполнены budget starvation, длинный sparse tail и монотонный рост цены. Они меняют входные условия и маркируются `ADVERSE_SCENARIO_EFFECT_DIFFERENT_INPUTS`; это не matched policy ablation. Например, в budget-starvation diagnostic для B7 при 176 steady offers наблюдалось 159 deadline misses и p95 accepted-to-RPC 763 181 ms; у reference того же diagnostic seed — 0 misses и 26 389 ms. Финализировано соответственно 143 и 160 steady events. Нельзя трактовать меньший оплаченный subtotal незавершённой бюджетно ограниченной серии как выигрыш.

W6 сохраняет реальные invalid signatures, exact duplicates, подлинный same-position conflict, withheld predecessor и payload 8192 bytes. Requests и unique logical events учитываются отдельно. Новый network workload generator переподписывает только domain-bound bytes под явно публичные fixture keys, сохраняет расписание/инъекции и исходный cohort hash. Проверка подписи не отключается.

W8 имеет отдельный scope, как требует исходная методика. Сохранённый [boundary report](infra/evidence/benchmark-boundary.json) относится к предзагруженным 100 000 подписанным событиям, 20 producer по 5000, всем восьми selectors, точным ABI limits и отказам `STALE_QUOTE`/`BUDGET_EXHAUSTED`. Это историческое доказательство одного граничного снимка, а не 100 000 реальных admissions и не экономическая серия. Новые полноценные production NFR измерения описаны в отдельном scheduler evidence; они не подменяют этот snapshot. W8 не добавляется к 5024 группам экономической simulation матрицы.

Отдельный [saturated fairness microbenchmark](infra/evidence/benchmark-saturated-fairness.json) сохраняет исходный commit, подписанные 10 240 событий и два совпавших повтора. Его 12 возможностей собрать пакет и метрика выбранных marginal bytes относятся к `SIMULATED_SELECTION`, а не к finalized delivery. Старые fairness и W8 результаты не переименованы в measurements финального v4 runtime.

W7 simulation остаётся моделью отказов. Новый local network controller отдельно умеет фактически проксировать запросы, выдавать RPC/archive outages, терять ответ после успешной upstream отправки и вызывать pinned disposable reorg executable. Exit 0 не является reorg evidence: проверяются старый/новый head, сохранённый родитель и finalized anchor. Пропущенное временное окно не переносится на более удобное время. `TEST_CLOCK` fixtures не могут получить положительный qualification flag.

Фактически выполненные HTTP tests проверяют настоящий loopback proxy и потерю ответа с ровно одной upstream отправкой; блоки и reorg proof в этих тестах синтетические. Новая живая EL+CL W7 серия не выполнена. Отсутствующая или отрицательная fault qualification сохраняется как `OBSERVED_WITH_UNQUALIFIED_FAULTS` либо `BLOCKED`; такие arms не исчезают из coverage.

## 7. Что добавлено в реализацию

### 7.1. Campaign и восстановление

`analysis/campaign.py`, `campaign_plan.py` и `campaign_analysis.py` связывают exact matrix, single-writer lock, immutable receipts, training release, independent replay, resource/time/heap caps и строгую статистику. Прерывание останавливает только собственный child process. Возобновление проверяет runtime, план, анализ и каждый завершённый artifact. Незавершённая попытка сохраняется; повтор требует явного `--retry-incomplete`.

Проверено реальное прерывание variant campaign и последующее завершение всех 49 groups. Отдельная копия завершённого среза сначала прошла проверку, затем изменение одного result byte вызвало checksum mismatch. Исходный каталог не изменялся. Более ранняя кампания была остановлена при изменении scheduler runtime после 16 завершённых groups; эти материалы сохранены. Это проверка запрета смешивать результаты разных реализаций.

Финальные runtime и raw campaigns упакованы без усечения. Проверена отдельная распакованная копия v4: восстановлены зависимости при совпадении Node, полного lockfile и каждого inventory checksum, затем получен прежний runtime fingerprint и прежний отчёт 25/25. Изменение одного byte в этой копии отклонено текущим verifier. Это same-host проверка переноса артефакта; независимым повтором другим исполнителем на чистом стенде она не называется.

### 7.2. Common production comparator

`apps/publisher/src/research-comparator.ts` включается только по pinned operator file, для isolated disposable local context, отдельного payer и chainId, отличного от mainnet. Context связывается с profile под lease/fence; normal worker и иной profile отклоняются. Public policy API сохраняет собственный production selection.

B0–B4 используют тот же baseline packing code, B5 — production weighted selection без дополнительного cost wait, B6 — frozen score с durable state, B7 — обычное production adaptive решение. Все проходят общий exact encoding, verification, estimate, reserve-before-sign/send и nonce путь. В каждой batch journal записан фактический алгоритм.

PG regression проверяет 181 настоящую admitted запись B1: delayed sequence 2 оставляет только sequence 1; наступление eligibility открывает 180 записей, занимающих 126 944 ABI bytes; BLOCKED middle record тоже закрывает prefix. Неправильный размер отклоняется. Для всех восьми policies выполнены prepare/sign и проверка подписанной транзакции; blob paths проходят настоящий KZG. RPC inputs здесь fixtures, поэтому тест не является оплаченной network campaign.

### 7.3. Network journal, независимое наблюдение и сбои

Нормализованный SQLite journal хранит inputs/outcomes/receipts отдельно. Обычный progress query не перечитывает весь workload. Preflight и start проверяют события постепенно и сохраняют cursor; immutable start command позволяет восстановиться до создания run без смены review/idempotency key. Финальные initial nonce/head сохраняются атомарно с run после idle check.

Incremental adapter сканирует новые блоки ограниченными страницами и читает independent reader до 256 IDs с concurrency 8. Кэширует только proof внутри poll, сохраняет короткую nonfinal ветку и согласованный EL+CL finalized anchor. Nonfinal reorg между RPC calls отклоняет sample и повторяет его с прежнего cursor; finalized hash conflict останавливает исследование. Неравные высоты EL/CL при переходе finality не считаются доказанным hash conflict и не дают нового anchor до повторной проверки.

Journal атомарно применяет deltas, orphan marks, finalized upgrades и checkpoint. Канонический paid revert включается в стоимость; orphaned receipt сохраняется как history, без ложного canonical debit. Independent finalized proof одного occurrence не теряется при orphan другого occurrence того же event. `applied` остаётся `null`: работа business consumer этим наблюдателем не измеряется.

### 7.4. Экспорт и совместимость исторических доказательств

Selected-mode export содержит training selection, его pin и воспроизводимые scripts. Новый verifier проверяет binding, а не только имена файлов. Исторический `release-replay` экспорт использует exact scripts исходного pinned archive; иначе обновление exporter меняло бы байты уже опубликованного ZIP. Исторические normal ZIP SHA `515cc9e9d48b9f3f798fcdda14fcf3a430b9b92f8514f8f04d036c4cea6d6a3f`, 804 805 bytes, и payload ZIP SHA `02c8c56847260e7dd1ae14f4ea9961186c35c64ce13cc23fc577db6b40cb8033`, 870 108 bytes, сохранены. Targeted PG auth/benchmark test подтвердил обе версии.

## 8. Калибровка и пределы модели

Исторический [benchmark-gas-electra.json](infra/evidence/benchmark-gas-electra.json) содержит шесть реальных receipts на трёх genesis: один fit и пять checks для direct Prague/Electra Registry path. Для этих конкретных записей ошибка modeled gas равна нулю; сохранены intrinsic/floor gas, calldata bytes, receipt gas и transaction hashes. Нулевую ошибку на шести записях нельзя распространять на произвольные payload distributions, размеры, code changes или другие forks.

Simulation использует `SIMULATED_EXOGENOUS`: цены и будущие arrivals задаются frozen источником, но online policy видит только доступный префикс. Regression изменяет будущие fees/offers и проверяет неизменность уже принятых решений. Реальная fee history не воспроизводится побайтно между последовательными network arms. Поэтому network auditor сохраняет `causalFeeEffectClaim=false`, даже если будущая серия даст полные receipts.

Hard NFR измерения и G6 рассматриваются отдельно от стоимости алгоритма. Разные исходные метрики, wall-clock host, SQL scans и собственный критический runtime inventory не заменяются simulation latency. Этот документ не присваивает PASS G6; см. отдельные scheduler evidence и общий `R1_STATUS.md`.

## 9. Трассируемость и остаток приёмки

| Задача | Реализованный механизм | Приёмочное ограничение |
|---|---|---|
| BB-052 | Benchmark Lab/BFF, lifecycle, metadata/payload export с RBAC и exact checksums | Новая private network comparison предназначена для CLI; её непроведённый запуск не объявляется UI result |
| BB-060 | Frozen design и versioned execution protocol, exact matrix/seeds/resources | Доказательства относятся к конкретным pins |
| BB-061 | Все восемь policies; common simulation и private production transaction path | Реальные сопоставленные network arms ещё не выполнены |
| BB-062 | Signed cohorts, fee traces, replay и domain-safe W6 generator | Fault simulation и HTTP fixtures не заменяют local EL+CL/testnet |
| BB-063 | Durable campaign/network lifecycle, resumable export, checksums и analysis | Incomplete и failed попытки сохраняются |
| BB-064 | Историческая Electra receipt calibration и её replay | Свежая полная калибровка на каждом заявляемом fork не выполнена |
| BB-065 | Исполняемые training/held-out, ablations/sensitivity/adverse controls | Full matrix blocked; финансовые выводы недоступны |
| BB-066 | Этот report, сырые таблицы/пары, отрицательные результаты и точные ограничения вклада | Общая гипотеза экономии не подтверждена |
| BB-068 / G7 | Resource/correctness/coverage audit и отдельные evidence scopes | Нужны полный ресурсный стенд, живые network серии и independent clean-room repeat |

Соответствующие тестовые основания: T-SCH-009 — exact receipt cost; T-SCH-011 — deterministic replay; T-SCH-014 — predictor warmup/no future leakage; T-NFR-005 требует отдельного ресурсного измерения, а не одного факта существования fault generator. Полные критерии приведены в [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md).

Следующая приёмочная работа конкретна: предоставить место под неизменённую полную матрицу; выполнить её с сохранением всех outputs; подготовить isolated matched EL+CL stacks и настоящий reorg controller; выполнить 144 arms и separate testnet qualification с независимым reader; завершить per-fork calibration и чистый replay другим исполнителем. Новую методику с иным drain, если она потребуется, следует preregister отдельной версией до получения её результатов, сохранив нынешний отрицательный вывод.

## 10. Воспроизведение и доказательства

Пошаговые команды, точные side effects и структура каталогов: [CAMPAIGNS.md](apps/benchmark-runner/CAMPAIGNS.md) и [NETWORK_COMPARISON.md](apps/benchmark-runner/NETWORK_COMPARISON.md). Машиночитаемые планы, checksums, runtime inventories, отчёты и логи перечислены в [evidence index](infra/evidence/main-research-2026-11-30/README.md). Он различает текущий повтор, исторические snapshots, tests, diagnostics и невыполненную внешнюю qualification. Никакой из этих материалов не удаляет исходные критерии G7.


---

<a id="chapter-29"></a>

# Приложение A. Термины и инварианты

*Модульный источник: [appendices/A_GLOSSARY.md](appendices/A_GLOSSARY.md).*


## Словарь

| Термин | Значение в BB-1 |
|---|---|
| Event | Логическое подписанное сообщение с устойчивым eventId |
| Envelope | API/SDK представление полей события, payload bytes и signature |
| eventId | EIP-712 signing digest; не txHash и не hash JSON |
| Lane | Domain/app/producer/epoch/stream; единственная область sequence порядка |
| Position | Lane плюс sequence; две подлинные версии означают equivocation |
| Topic/stream | Именованный поток приложения; не общий порядок всех producer |
| Batch | Канонический ABI пакет одного appId с одним или несколькими records |
| Blob frame | Длина batch+bytes+zero padding, уложенные в31байт каждого field element |
| Commitment | KZG обязательство над полным blob; не producer signature |
| Versioned hash | Ссылка transaction на commitment; не eventId |
| Publication/occurrence | Конкретный факт регистрации в block/tx/log; один event имеет несколько occurrences |
| Canonicality | Принадлежность принятой ветке цепи по trusted source |
| Finality | Подтвержденная граница chain history; отдельна от доступности payload |
| Availability | Возможность получить полные корректные bytes сейчас |
| Verification | Проверка crypto/domain/schema/authorization, отдельно от canonicality |
| Contiguous prefix | Непрерывная проверенная последовательность от1 без gap/conflict |
| Checkpoint | Producer-signed заявление о lastSequence/lastEventId; ограниченная полнота |
| Outbox | Устойчивая запись публикации, атомарная с producer business change |
| Inbox | Consumer ledger применения eventId, атомарный с локальным эффектом |
| ACK | Broker notification после consumer commit; сам по себе не доказывает effect |
| Lease/fence | Ограниченное во времени право DB обработки, не отзыв уже подписанного tx |
| Attempt family | Один nonce и immutable batch, несколько fee replacement hashes |
| UNKNOWN | Результат send неизвестен; не означает «не отправлено» |
| DLQ | Ошибка обработки после лимита попыток; cursor не продвигается |
| EDF | Выбор ближайшего deadline с учетом необходимых prefix |
| DRR | Weighted deficit round robin по marginal encoded bytes |
| Reserve | Резерв normal capacity либо monetary budget; виды явно различаются |
| Service debit | DRR обслуживание; не ETH расход |
| Actual cost | Итоговый canonical receipt cost; nonfinal наблюдение provisional |
| SLA/SLO | В ТЗ используется условная цель SLO, не договорная гарантия публичной сети |
| RPO/RTO | Допустимая потеря/время восстановления для конкретной модели отказа |
| P0/P1/P2 | MVP / обязательный полный R1 / будущая работа |
| M/G/T/REQ | Этап / приемочный gate / тесткейс / нормативное требование |

## Главные инварианты для code review

1. Нельзя изменить подписанное поле и сохранить eventId.
2. Нельзя считать successful Registry log проверенным сообщением без reader verification.
3. Нельзя переиспользовать sequence с другим digest, даже для retry или смены serviceClass.
4. Нельзя отбросить late predecessor по одному max-sequence watermark.
5. Нельзя публиковать другой immutable batch на неопределенном nonce.
6. Нельзя вернуть202 до durable commit или потерять signed raw tx после send.
7. Нельзя применить irreversible default effect до finalized/available/valid/authorized contiguous event.
8. Нельзя выполнить inbox, business change и cursor в независимых transactions и обещать local once-effect.
9. Нельзя пропустить DLQ/GAP/conflict ручным cursor advance в R1.
10. Нельзя использовать future fee trace для online policy либо скрывать rejected/pending cohort.
11. Нельзя выдавать retention сетевого узла за гарантированный собственный archive.
12. Нельзя считать отсутствие найденного аналога доказанным мировым приоритетом.

Это краткое review-напоминание. Точные требования и исключения находятся в нормативных главах; данное приложение не вводит дополнительный скрытый протокол.


---

<a id="chapter-30"></a>

# Приложение B. Словарь конфигурации и исходные значения

*Модульный источник: [appendices/B_CONFIGURATION.md](appendices/B_CONFIGURATION.md).*


Ниже перечислены **проектные defaults**, не измеренные параметры сети. Имена logical keys обязательны для документации; реализация может использовать JSON/YAML representation, генерируя один shared schema. ENV secrets/paths определены в [14_DEVOPS.md](docs/14_DEVOPS.md). Unknown fields запрещены. После bootstrap неизменяемые поля нельзя редактировать UI policy API.

## 1. Неизменяемый deployment/application manifest

| Key | Тип | Значение/правило |
|---|---|---|
| protocolVersion / codecVersion | uint16 | 1 /1 |
| chainId | decimal uint256 string | Реальная сеть M0, >0 |
| networkFingerprint | bytes32 | Проверенный genesis/network identifier |
| registry | address | Реальный deploy, codehash подтвержден |
| deploymentStartBlock | decimal string | Из receipt deployment |
| registryRuntimeCodeHash | bytes32 | Exact artifact/runtime bytes |
| appId | bytes32 | Ненулевой, закреплен manifest |
| domainName / domainVersion | strings | BlobBus /1 |
| allowedProducerEpochs | список grants | Producer/epoch/stream/serviceClass entitlement |
| schemas | список exact byte refs/digests | schemaId=Keccak bytes, SHA256 supply-chain digest |
| finalityTrustMode | enum | TRUSTED_RPC либо OWN_EL_CL; явно выбрать |
| publicationShape | enum | DIRECT_REGISTRY_CALL |
| transportCapabilities | versioned object | Active fork, RPC/client versions, wrapper/proofs/retrieval |
| dependencyManifest | digests/versions | Pin Node/pnpm/compiler/libs/images/setup |

## 2. Протокольные и admission limits

| Key | Default | Семантика |
|---|---:|---|
| maxPayloadBytes | 8192 | Valid record cap; raw invalid evidence parser ограничен total batch |
| maxBatchRecords | 256 | Отдельный cap; physical capacity обычно меньше |
| maxBatchBytes | 126972 | До blob frame prefix |
| blobBytes | 131072 | Ethereum blob size |
| frameDataBytes | 126976 |4096×31 включая length prefix |
| maxHttpBodyBytes | 131072 | До parsing, write compression disabled |
| maxQueuedEvents | 100000 | Durable global pending limit |
| maxQueuedPerProducer | 5000 | Aggregate по всем streams |
| urgentProducerRateBytesPerSec | 8192 | Token refill для class1 |
| urgentProducerBurstBytes | 32768 | Per-producer bucket cap |
| urgentGlobalRateBytesPerSec | 16384 | Общий refill |
| urgentGlobalBurstBytes | 126972 | Общий burst |

Повышение wire cap требует новой согласованной protocol version; снижение deployment admission cap возможно только если не ломает объявленные compatible limits и применимо к новым запросам. Queue limits/urgent quotas — операционная policy с revision. Payload длина и signature65 проверяются как валидность приложения; архив raw invalid records не должен разрушать forensic evidence из-за SQL CHECK.

## 3. Scheduler policy

| Key | Default | Проверка/область |
|---|---:|---|
| classDurationMs.urgent | 15000 | >guard+tick; immutable для уже accepted |
| classDurationMs.standard | 60000 | Аналогично |
| classDurationMs.bulk | 300000 | Аналогично |
| producerWeight | 1 | Integer1..100 |
| drrQuantumBaseBytes | 1024 | Quantum=base×weight |
| deficitCapBytes | 253944 |2×maxBatchBytes |
| normalReserveBasisPoints | 2000 |20%, integer basis points |
| tickMaxIntervalMs | 1000 | Wake on admission/head/deadline также |
| candidateRecordsMax | 1024 | Bounded plan metadata |
| scannedRowsMax | 4096 | Предел одного tick |
| headPageMax | 256 | Rotating discovery page |
| guardMs | 2000 | Main B7 fixed guard |
| waitStepMaxMs | 1000 | С повторной проверкой условий |
| predictionHorizonMaxMs | 5000 | Grid1..5s |
| minimumSavingsBasisPoints | 500 |5%, rational comparison |
| ewmaNumerator / denominator | 1 /5 | Точная integer EWMA |
| predictionMinRateBins | 5 | Полные1000ms bins |
| predictionMinFeeHeads | 3 | Новые canonical heads |
| feeQuoteMaxHeadAge | 2 | Также ancestry check |
| queueHighWatermarkBasisPoints | 8000 |80% global cap запрещает savings WAIT |
| unresolvedNonceFamiliesPerEoa | 1 | До canonical mined receipt |

Budget/fees (`maxFeePerGas`, `maxPriorityFeePerGas`, `maxFeePerBlobGas`, `totalBudgetWei`, `gasLimitSafetyPolicy`) задаются явно владельцем тестовой среды на M0; безопасного универсального числового значения нет. Отсутствие caps блокирует broadcast. Budget unit — wei string; нулевой budget означает невозможность трат, а не unlimited. Если нужна unlimited исследовательская simulation, она маркируется отдельным mock budget profile и не переносится в live signing.

## 4. Reader/delivery/control

| Key | Default | Правило |
|---|---:|---|
| readPageDefault / max | 100 /500 | Bounded snapshots |
| readSnapshotTtlSec | 300 | Expired cursor410 |
| readSnapshotMaxRows | 100000 | Materialization bounded |
| readSnapshotsPerPrincipal | 4 | Нельзя обходить quotas cursor fanout |
| inlineOccurrencesMax | 20 | Остальные через collection endpoint |
| sseHintBufferMax | 1000 | Slow client disconnect; poll recovers |
| deliveryLeaseMs | 30000 | Renew не входит в R1 |
| retryBaseMs / capMs | 1000 /60000 | Exponential full jitter |
| deliveryMaxAttempts | 10 | ЗатемDLQ без cursor advance |
| subscriptionStart | earliest | Arbitrary bootstrap cursor P2 |
| rawBlobMinRetentionDays | 90 | Не разрешает delete declared recovery range |
| eventAutoDelete | false | Events/signatures/occurrences/policy history retained |

## 5. Изменение и валидация

Operational patch содержит base revision, idempotency key, actor и reason. Dry-run вычисляет новые caps, активные reservations, affected scopes и нарушения invariants, но не отправляет tx и не меняет cursor. Activate создает append-only version. Если новый cap ниже уже зарезервированного backlog/budget, existing commitments не исчезают: freeze новых admissions/attempts до выполнения commitments; explicit over-cap состояние показывается. Нельзя «исправить» oversubscription удалением ledger rows.

Перед запуском validate проверяет все обязательные файлы, числовые пределы, domain/codehash, наличие secrets только у нужной роли, current schema version и network capabilities. На ошибке fail closed для write/delivery; диагностические health endpoints остаются доступны в пределах security policy. Ни один пример из ТЗ не является готовой конфигурацией реального funded deployment.

## Дополнение: прикладной контур и курсовая

Новые настройки CLOUD_ENABLED/PROVIDER/DATABASE_URL/MIGRATION_DATABASE_URL/PROVISION_DATABASE_URL/TLS_CA_FILE/POOL_MAX/CONNECT_TIMEOUT_MS/STATEMENT_TIMEOUT_MS/HTTP_TIMEOUT_MS/POLL_INTERVAL_MS/INSTALLATION_ID, COURSE_DEMO_ORIGIN, JOB_DRAFT_MAX_PER_APP и JOB_DRAFT_BODY_MAX_BYTES нормированы [главой24](docs/24_LOCAL_CRUD_AND_CLOUD.md). Секреты не сериализовать в public manifest; сохранять только факт наличия, безопасный config hash и версии schemas. Coursework metadata (approvedTopic,studentName,group,institute,defenseSlot,reportUploadDeadline,reportFreeze,rehearsalDate) имеет явные UNKNOWN до подтверждения; не использовать их как runtime auth grants.

`cloud-enabled=false` означает dev-профиль с неполным course readiness. `true` требует реального remote endpoint и safe credentials, fail-closed workspace authorization. Нельзя незаметно заменять remote DB локальной при outage. Optional AI capability=false по умолчанию; при выборе отдельные model/provider/prompt version/budget/timeouts без вмешательства в protocol state.


---

<a id="chapter-31"></a>

# Приложение C. Reference vectors для BB-1

*Модульный источник: [appendices/C_REFERENCE_VECTORS.md](appendices/C_REFERENCE_VECTORS.md).*


Эти значения рассчитаны при подготовке ТЗ для конкретного синтетического fixture. Keccak вычислен OpenSSL; ECDSA проверена против публичного ключа через cryptography/OpenSSL, recovery parity проверена операциями OpenSSL secp256k1. Проверены длины ABI/frame/blob и обратимость framing. Это **не запуск реализации BlobBus**, не KZG/testnet испытание и не независимая conformance проверка JavaScript/Solidity. На M1 значения должны совпасть у двух продуктовых реализаций; расхождение блокирует gate и расследуется.

## C.1. Входной Event fixture

Chain31337 и registry0x111… — только синтетический domain; контракт по этому адресу здесь не развертывался. Приватный scalar1 — общеизвестный учебный ключ для этой fixture; запрещено использовать его с реальными средствами. Payload0xdeadbeef — fixture для hashing, signature и codec; это не JSON GPU demo и не valid application admission. SchemaId0x444… — синтетический identifier без утверждения о соответствующей зарегистрированной схеме. На M1 отдельно добавляется полностью разрешенный application fixture с настоящим hash schema bytes.

```json
{
  "protocolVersion": 1,
  "chainId": "31337",
  "registry": "0x1111111111111111111111111111111111111111",
  "appId": "0x2222222222222222222222222222222222222222222222222222222222222222",
  "streamId": "0x3333333333333333333333333333333333333333333333333333333333333333",
  "producer": "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
  "producerEpoch": "0",
  "sequence": "1",
  "previousEventId": "0x0000000000000000000000000000000000000000000000000000000000000000",
  "schemaId": "0x4444444444444444444444444444444444444444444444444444444444444444",
  "eventType": 1,
  "createdAtMs": "1700000000000",
  "serviceClass": 2,
  "payload": "0xdeadbeef",
  "signature": "0x0a35f9129ae2a9d179909c2b359af19c50c7d625e879c2869e562d545fc83b4e11c81087c0062132dd2255b592d92655d138298bfbe00e84b9d816808a42fb301c",
  "expectedEventId": "0x7152dc00e365ba09ce917baff07a6fea663e101728bd48beb915e072040448ea"
}
```

Подпись недетерминированно создана один раз и сохранена как конкретный vector. Другая корректная low-s подпись того же digest остается тем же eventId; ожидать побайтово одинаковую подпись от любого signer нельзя.

## C.2. Ожидаемые значения

| Значение | Точные bytes/число |
|---|---|
| keccak256(empty) | `0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470` |
| EVENT_TYPEHASH | `0xf50127c5250a9f154fcf9362f83d12dafb6da93eac6ae6f225ec0c5d9794ec40` |
| DOMAIN_TYPEHASH | `0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f` |
| domainSeparator | `0x3f4306ea341c2d00ff057dbb095dda1f88969ebd1942d982e44e4b9761638413` |
| payloadHash | `0xd4fd4e189132273036449fc9e11198c739161b4c0116a9a2dccdfa1c492006f1` |
| structHash | `0x8a669df80e8f7ebb7e4499bf9ab3b6915ad93d1f12dda69b339bd088827325da` |
| eventId | `0x7152dc00e365ba09ce917baff07a6fea663e101728bd48beb915e072040448ea` |
| laneId | `0x32880a391c09f38c31799ca093b73275f7372deca9cf7e4089c5d14953c71588` |
| batchHash | `0xda8faa6bee60880a65c7c813d05d8c66fc791809f7ba0db91ccbd8e3036ef61d` |
| batchLength | `800` |
| frameLength | `126976` |
| blobLength | `131072` |
| blobSha256 | `0x8d5f4fd32fe74c0b8bc21b105a908aba9f3af2c84288bac3bafc4dd38784fd6b` |
| checkpointStructHash | `0x69169ab5115339b43f351341728704b8bb92cf8014bf7eeec16ec19577000b23` |
| checkpointId | `0x91927d3e3f77e87d54ccf7f7b86de5aff7ad2945ca96cf04daff3ca73c7e9cd3` |
| checkpointSignature | `0x46051c5cf7e68e2722bdb8dc5f81c09e434c23e1e750d7f9e1bee886f72eec4a2745d9926c017bb68dbda0fd866aae4918ad4ca994b96b662cf9803d673852a61c` |

Checkpoint использует тот же appId/streamId/producer/epoch, lastSequence1, lastEventId=eventId выше, issuedAtMs1700000001000. Его подпись не является подписью Event.

## C.3. Полные канонические ABI batch bytes

Ниже один batch из одного record. Строки hex нужно соединить без LF перед декодированием; префикс0x один. Это не transaction calldata функции publishCalldata: function selector и внешние ABI arguments добавляются отдельно.

```text
0x
424c4f4242555331000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000000000007a69
0000000000000000000000001111111111111111111111111111111111111111
2222222222222222222222222222222222222222222222222222222222222222
00000000000000000000000000000000000000000000000000000000000000c0
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000000000000020
0000000000000000000000007e5f4552091a69125d5dfcb7b8c2659029395bdf
3333333333333333333333333333333333333333333333333333333333333333
0000000000000000000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000000000000000
4444444444444444444444444444444444444444444444444444444444444444
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000018bcfe56800
0000000000000000000000000000000000000000000000000000000000000002
0000000000000000000000000000000000000000000000000000000000000160
00000000000000000000000000000000000000000000000000000000000001a0
0000000000000000000000000000000000000000000000000000000000000004
deadbeef00000000000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000041
0a35f9129ae2a9d179909c2b359af19c50c7d625e879c2869e562d545fc83b4e
11c81087c0062132dd2255b592d92655d138298bfbe00e84b9d816808a42fb30
1c00000000000000000000000000000000000000000000000000000000000000
```

Внешний ABI header: magic=word0, codec=word1, chain=word2, registry=word3, appId=word4, array offset192=word5. Array count1, offset tuple32 относительно начала offsets section. Tuple head11words; payload offset352, signature offset416. Blob frame prefix — `00000320` (800 big-endian); после batch126172 нулевых frame bytes. Затем каждая31-byte группа дополняется старшим нулевым byte до32.

## C.4. Негативные мутации

| Изменение | Ожидаемый результат |
|---|---|
| payloaddeadbeef→deadbeee, оставить исходную signature | Новый payloadHash/eventId; INVALID_SIGNATURE |
| chainId31337→31338 или другой registry с исходной signature | Domain mismatch либо invalid signature в иной среде |
| v27/28 заменить на0/1 | INVALID_SIGNATURE, implicit normalization запрещена |
| s заменить на n−s | High-s rejected даже если математически эквивалентно |
| Сменить только валидную подпись того же digest | Duplicate eventId; иной batchHash допустим |
| Добавить byte к ABI batch | STRUCTURE_INVALID из-за noncanonical/trailing data |
| Указать frame length801 при тех же800bytes batch | STRUCTURE_INVALID либо trailing decode failure |
| Сделать frame padding ненулевым | STRUCTURE_INVALID |
| Старший byte field element сделать1 | Не BB-1 framing, reject |
| Корректный canonical ABI, но signature64bytes у отдельного record | Record INVALID, batch PARTIALLY_VALID |
| Корректный canonical ABI, payload8193bytes у record | Record INVALID, независимые lanes могут продолжиться |
| Эту binary fixture проверить под GPU JSON schema | INVALID_SCHEMA; это ожидаемо для другой application schema |

## C.5. Что дополнить при реализации

M1 создает machine-readable fixture files из этого Markdown и сравнивает viem/Foundry hash+ABI outputs. M0/M2 добавляют реальные KZG commitment/versioned hash/proofs под закрепленным setup, transaction calldata/selectors/topics и RPC roundtrip. Здесь намеренно не выдуманы KZG commitments или deployed receipts. Полный131072-byte blob однозначно восстанавливается из указанных800ABIbytes и framing; его SHA-256 приведен для проверки генерации.


---

<a id="chapter-32"></a>

# Приложение D. Проверка комплекта ТЗ

*Модульный источник: [appendices/D_DOCUMENT_QA.md](appendices/D_DOCUMENT_QA.md).*


Версия1.1.0,28ноября2026. Проверки ниже относятся к **качеству документации и архива**, не подтверждают работающий продукт, реальные deployments, программные тесты, экономию или оценку курсовой.

| Проверка документа | Результат |
|---|---|
| Реестр требований | 314 уникальных деклараций: 204P0 + 110P1 |
| Сохранение исходного объёма | Все258 исходныхREQ присутствуют с прежним приоритетом; исходные101 T-cases сохранены |
| Защищённые главы |03/04/05/06/13 и reference vectors совпадают сv1.0 за исключением номера редакцииТЗ |
| Трассируемость | КаждоеREQ имеет источник, задачи, плановыеT-IDs, gate и evidence method |
| План тестирования | 137 определённых сценариев:101исходный +12APP +12CLOUD +12COURSE; все продуктовые прогоны ещё NOT_RUN |
| Backlog |88основных задач +9P2; граф без циклов/неизвестных зависимостей; P0 не зависит отP1 |
| Инженерная/учебная приёмка | G0–G8 сохранены; C0–C5 добавлены, внешняя сдача не выдаётся за состоявшуюся |
| Критерии PDF |12строк rubric,55+25+20,точные страницы; localCRUD/cloud/UML/отчёт/защита отражены |
| Техническая согласованность | Независимый review local publish/namespace/grants/receipts и cloud context/RLS/quotas/outage; замечания внесены |
| Markdown | UTF-8, закрытые fences, согласованные столбцы таблиц и существующие относительные ссылки |
| UML |4исходных UML блока двух типов,проверены связи/границы; sequence parser успешен; изображения для отчёта нужно экспортировать и визуально проверить при его сборке |
| Сборка | ЕдиныйFULL из модулей,нормализация ссылок,MANIFEST SHA-256,ZIP CRC и побайтовая проверка |

## Границы выполненной проверки

Предоставленный25-страничныйPDF извлечён и сверен с изображениями страниц,включая требования UI/CRUD,форматирование итаблицу баллов. Официальная страницаГУАП и первичные cloud/SQL руководства проверены; titleDOCX здесьне заполнен. Mermaid sequence syntax прошла parser. Полный browser render UML в текущем runtime не получен из-за отсутствующего исполняемого Chromium; это не объявляется визуальной проверкой экспортированных схем. Исходники class/sequence проверены вручную и должны пройти pinned renderer при создании отчёта.

Выполнен аудит спецификации: signed Event/ABI/limits не изменены; mutable deletion ограничен DRAFT/view/note; publisher/reader independence сохранена; JobDraft publish и remote workspace не смешивают local/cloud transactions; identity/grants и sanitized receipt replay согласованы с API. Проверка документа не заменяет реальные T-APP/CLOUD/COURSE.

## Что остаётся будущей разработкой

Квалификация M0, программная реализация, реальные local/cloud подключения, все прогоны и измерения, фактические screenshots, полный учебный DOCX/PDF, презентация и защита выполняются поТЗ. СтатусыPLANNED/NOT_RUN не повышаются от наличия текста требования или тесткейса. Новизна/экономия/баллы не обещаются заранее.

## Автоматическая проверка рабочего дерева

В профильных главах найдены 314 уникальных требований (204 P0 и 110 P1) и 137 тестовых сценариев. В backlog проверены зависимости 88 основных задач и 9 отложенных задач. Проверены связи REQ с задачами и тестами, локальные ссылки в модульных источниках, целостность публичного ZIP и его манифеста. Результаты программных испытаний хранятся в [каталоге доказательств](infra/evidence).


---

<a id="chapter-33"></a>

# Приложение E. UML-модели прикладного контура

*Модульный источник: [appendices/E_UML_MODELS.md](appendices/E_UML_MODELS.md).*


**Версия: 1.1.0. Статус: проектные модели будущей реализации.** Четыре модели двух типов UML — классов и последовательности — предназначены для отчёта с пояснениями. Они не подтверждают выполнение кода/испытаний. Основание: COURSE-2026, с. 7; [глава 22](docs/22_COURSEWORK_ALIGNMENT.md).

Полные поля/ограничения определены в [главе 24](docs/24_LOCAL_CRUD_AND_CLOUD.md), [модели данных](docs/07_DATA_MODEL.md), [архитектуре](docs/02_ARCHITECTURE.md) и [протоколе](docs/03_PROTOCOL.md). Диаграммы не заменяют физическую схему; при изменении реализации обновлять их вместе с пояснениями.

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

Signer вызывается **без SQL lock**, подписывает сохранённый digest. Ошибка оставляет PENDING_SIGNATURE; CAS сохраняет bytes/eventId. После READY_TO_SEND retry использует сохранённую подпись. Дальнейшие publisher/chain/reader/consumer шаги заданы [главой 06](docs/06_DELIVERY_AND_RECOVERY.md) и вынесены за пределы этой диаграммы.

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

Проверить рендер, читаемость на странице, стрелки/кратности и отсутствие обрезки. В отчёте назначить последовательный номер, подпись **под рисунком по центру**, ссылку из текста и пояснение. UML — проектная иллюстрация, не UI screenshot и не результат продуктового теста. Evidence: EV-COURSE-007 из [приложения F](appendices/F_COURSEWORK_EVIDENCE.md).



---

<a id="chapter-34"></a>

# Приложение F. Доказательства выполнения курсовой и рабочие чек-листы

*Модульный источник: [appendices/F_COURSEWORK_EVIDENCE.md](appendices/F_COURSEWORK_EVIDENCE.md).*


**Версия: 1.1.0. Статус: план будущих доказательств.** Перечень связывает полный R1 с критериями ГУАП, отчётом и защитой. На момент подготовки ТЗ приложение не содержит результатов испытаний, снимков работающего продукта, подтверждения подачи или оценки. Пустая запись, заранее присвоенный идентификатор либо хороший макет не означают PASS.

Связанные документы: [22_COURSEWORK_ALIGNMENT.md](docs/22_COURSEWORK_ALIGNMENT.md), [23_REPORT_AND_DEFENSE.md](docs/23_REPORT_AND_DEFENSE.md), [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md), [24_LOCAL_CRUD_AND_CLOUD.md](docs/24_LOCAL_CRUD_AND_CLOUD.md). Идентификаторы ниже стабильны; физический путь будущего артефакта заполняется после его появления.

В рабочем дереве появился первый набор фактических кадров по EV-COURSE-011. Для сценариев local CRUD доступны браузерный тест, SQL-проверка после удаления и два независимых восстановления опубликованного задания. Наблюдения и ограничения каждого шага перечислены отдельно от исходного плана. [Индекс кадров и сквозной прогон](infra/evidence/dashboard.md)

## F.1. Семантика записей

| Статус | Значение | Что запрещено |
| --- | --- | --- |
| PLANNED | Определены предмет, метод и ожидаемый артефакт, работа ещё не выполнена | Представлять запись как фактическое подтверждение |
| NOT_RUN | Испытание/проверка ещё не проводилась | Считать его прошедшим на основании компиляции или чтения кода |
| PASS | Наблюдаемое условие выполнено и доступно проверяющему по evidence | Ставить PASS без digest/release/даты/проверяющего |
| FAIL | Проверка выявила конкретное несоответствие | Скрывать её удалением строки или изменением thresholds задним числом |
| BLOCKED | Испытание невозможно закончить по конкретной внешней/технической причине | Приравнивать к PASS или заменять реальную зависимость mock успехом |
| NOT_DONE | Внешнее действие, например подача/защита, ещё не состоялось | Заполнять предполагаемую дату как фактическую |
| OPTIONAL_NOT_IMPLEMENTED | Необязательная AI-функция отсутствует | Заявлять бонус за использование помощника при разработке |

`N/A` допустим только с обоснованием применимости к действительно опциональному/P2 материалу. Ни один из 12 базовых критериев курсовой нельзя исключить таким способом. Требования полного R1 также сохраняются. Правила базовых критериев и бонусов: [COURSE-2026, с. 20–21].

## F.2. Реестр доказательств

Для каждого EV-COURSE создать фактический evidence record при выполнении работы. В колонке «Артефакт» указан **план**, а не наличие файла в архиве ТЗ.

| ID | Предмет доказательства | Планируемый артефакт / точный наблюдаемый результат | Связь | Исходный статус |
| --- | --- | --- | --- | --- |
| EV-COURSE-001 | Реквизиты и официальный бланк | Course metadata, фактическая форма подразделения, source URL/date, заполненный титульный лист | REQ-COURSE-002, REQ-COURSE-004; T-COURSE-001 | PLANNED |
| EV-COURSE-002 | Структура и навигация отчёта | Финальный DOCX/PDF с девятью элементами, auto TOC и протоколом перехода по его записям | REQ-COURSE-003, REQ-COURSE-005; T-COURSE-001 | PLANNED |
| EV-COURSE-003 | Календарь и тема | Реальное согласование темы, подразделение, слот защиты, точный срок подачи; неизвестное помечено | REQ-COURSE-002; C0 | PLANNED |
| EV-COURSE-004 | Оформление | Style audit, все page renders, список найденных/исправленных дефектов верстки, финальный PDF hash | REQ-COURSE-018; T-COURSE-001 | PLANNED |
| EV-COURSE-005 | Введение | Цель, задачи, актуальность, структура; map задачи→требования→evidence→вывод | REQ-COURSE-006; T-COURSE-002 | PLANNED |
| EV-COURSE-006 | Аналоги и prior art | Матрица минимум трёх программных решений с источниками/commit, разделение прямых/смежных аналогов и собственных claims | REQ-COURSE-007; T-COURSE-003 | PLANNED |
| EV-COURSE-007 | UML | Class и sequence sources, readable SVG/PNG exports, explanatory paragraphs, сверка с фактическим release | REQ-COURSE-008; T-COURSE-004 | PLANNED |
| EV-COURSE-008 | Схемы local/cloud DB | Таблицы полей/типов/ключей/relations, migration hashes, ownership/transaction/access explanation | REQ-COURSE-009; T-COURSE-004 | PLANNED |
| EV-COURSE-009 | Проектирование UI | Design tokens, screen map, rationale палитры/типографики/spacing, desktop/mobile reference views | REQ-COURSE-010; T-COURSE-004, T-COURSE-008 | PLANNED |
| EV-COURSE-010 | Самостоятельная инструкция | Глава 3 со всеми реализованными маршрутами, шагами и результатами; проверка другим читателем | REQ-COURSE-011; T-COURSE-005 | PLANNED |
| EV-COURSE-011 | Screenshot provenance | Индекс SC-001…SC-045 и дополнительных кадров, release/config/role/viewport/step/caption/checksum | REQ-COURSE-014; T-COURSE-005 | PLANNED |
| EV-COURSE-012 | Заключение | Goal-to-result matrix, фактические трудности/решения, ограничения и future work | REQ-COURSE-015; T-COURSE-006 | PLANNED |
| EV-COURSE-013 | Библиография | First-citation order audit, ГОСТ entries, reference map S-ID→report number, работоспособные URLs/DOIs | REQ-COURSE-016; T-COURSE-007 | PLANNED |
| EV-COURSE-014 | Приложение кода | Excerpts из actual commit, paths/symbols/file hashes, local/cloud connections и содержательная логика; redaction audit | REQ-COURSE-017; T-COURSE-007 | PLANNED |
| EV-COURSE-015 | UI quality и responsive | Проверка ноутбука/телефона, keyboard/focus/contrast, form/error/empty/loading states; defects и исправления | REQ-COURSE-010; T-COURSE-008 | NOT_RUN |
| EV-COURSE-016 | Полнота экранов/навигации | Route coverage, последовательность переходов меню/кнопками, refresh/back/forward, screen independence | REQ-COURSE-010, REQ-COURSE-011; T-COURSE-009 | NOT_RUN |
| EV-COURSE-017 | Полный local CRUD | UI create→refresh/read→update→refresh/read→delete→restart/read; draft ID/revision и отсутствие удалённой строки | REQ-COURSE-012; T-COURSE-010 | NOT_RUN |
| EV-COURSE-018 | Неизменность после публикации | Другой draft опубликован; edit/delete отвергнуты; snapshot/outbox/eventId/history не изменились | REQ-COURSE-012; T-COURSE-010 | NOT_RUN |
| EV-COURSE-019 | Реальная cloud DB и два устройства | Sanitized remote deployment reference, record ID, write revision A и прочитанная revision B, browser/device timestamps | REQ-COURSE-013; T-COURSE-011 | NOT_RUN |
| EV-COURSE-020 | Cloud conflict/outage/access | Stale revision отказ, cross-scope запрет, реальная недоступность adapter, отсутствие ложного save success и mock data | REQ-COURSE-013; T-COURSE-011 | NOT_RUN |
| EV-COURSE-021 | Презентация | Исходный файл и export, source/evidence notes к claims, readable figures и release identity | REQ-COURSE-019; T-COURSE-012 | PLANNED |
| EV-COURSE-022 | Runnable стенд | Clean-launch record, config without secrets, actual local/cloud probes, безопасные аккаунты/fixtures, runbook | REQ-COURSE-001, REQ-COURSE-019; T-COURSE-012 | NOT_RUN |
| EV-COURSE-023 | Репетиция | Дата/участники/версия, фактическая длительность, выполненные сценарии, вопросы и устранённые проблемы | REQ-COURSE-019; T-COURSE-012 | NOT_RUN |
| EV-COURSE-024 | Подача и защита | Реальное подтверждение загрузки correct file, дата защиты, фактические замечания и результат преподавателя | REQ-COURSE-002, REQ-COURSE-019; C5 | NOT_DONE |
| EV-COURSE-025 | Видеорезерв | Реальная короткая запись стенда, дата/release/mode, source run; только дополнительный материал | REQ-COURSE-019; T-COURSE-012 | PLANNED |
| EV-COURSE-026 | Полный R1 и research truth | G0–G8, immutable manifests, все восемь presets, raw metrics, replay, uncertainty, negative/failed/blocked results | REQ-COURSE-001, REQ-COURSE-020; T-COURSE-003, T-COURSE-006 | NOT_RUN |
| EV-COURSE-027 | Account lifecycle | Owner создаёт пользователя через форму; новый пользователь входит, меняет пароль по policy, открывает профиль, выходит | REQ-COURSE-011; T-COURSE-005 | NOT_RUN |
| EV-COURSE-028 | Optional обученный AI | Model/provider version, разрешённый input, фактический output, source metrics, ограничения и безопасный отказ | REQ-COURSE-020; optional scenario SC-045 | OPTIONAL_NOT_IMPLEMENTED |
| EV-COURSE-029 | Финальный integrity bundle | File manifest с checksums, release/evidence links, отсутствие секретов, воспроизводимый комплект для проверяющего | REQ-COURSE-001, REQ-COURSE-020; C3 | PLANNED |

Текущий T-COURSE-010 прошёл на чистой сборке `80c0386`. В EV-COURSE-017 зафиксировано чтение после перезапуска процесса producer, в EV-COURSE-018 — отказы изменения и удаления после публикации. Для SC-001…SC-017 доступны точные файлы, подписи, checksum, release и параметры съёмки. [Квитанции EV-COURSE-017/018](coursework/evidence/local-crud-acceptance.json) · [Индекс кадров](coursework/evidence/local-crud-screenshots.json) · [Реквизиты и состояние C0](coursework/evidence/course-metadata.json)

## F.3. Формат evidence record

Будущая реализация может хранить запись в JSON/YAML или таблице с теми же полями. Строки `TO_BE_FILLED` ниже являются примером структуры и не должны остаться в сдаваемом evidence.

```json
{
  "evidenceId": "EV-COURSE-017",
  "status": "NOT_RUN",
  "requirementIds": ["REQ-COURSE-012"],
  "testIds": ["T-COURSE-010"],
  "releaseCommit": "TO_BE_FILLED",
  "buildDigest": "TO_BE_FILLED",
  "configurationHash": "TO_BE_FILLED",
  "environment": "TO_BE_FILLED",
  "fixtureId": "TO_BE_FILLED",
  "capturedAt": null,
  "performedBy": null,
  "reviewedBy": null,
  "observation": null,
  "artifactPaths": [],
  "artifactChecksums": [],
  "limitations": [],
  "defectIds": []
}
```

`capturedAt` — реальное время с UTC offset. Local/cloud/chain time не смешиваются: у сетевой записи могут быть отдельные `acceptedAt`, commit time и block time. `performedBy` и `reviewedBy` могут совпасть только с явной записью факта совмещения, без заявления о независимой экспертизе. Подпись преподавателя/его оценка не генерируется программой.

Для каждого файла сохранить относительный путь внутри evidence bundle и SHA-256. Файлы нельзя тайно заменять под прежним checksum. Повторная проверка создаёт новую attempt/version с сохранением старого FAIL/BLOCKED и причиной исправления. Скриншот не заменяет raw evidence там, где технический gate требует receipt, SQL assertion, metric histogram или benchmark trace.

## F.4. Индекс скриншотов

План путей: `evidence/coursework/screenshots/SC-001-<short-name>.png` и аналогично далее. Это ожидаемые пути **будущего repository**, а не файлы текущего архива ТЗ. Индекс содержит `screenshotId`, `path`, `sha256`, `step`, `role`, `release`, `configHash`, `environment`, `device`, `browser`, `viewport`, `recordId/revision`, `caption`, `reportFigureNumber`, `capturedAt` и `redactionNote`.

| Screenshot ID | Предмет кадра | Обязательный смысл | Исходный статус |
| --- | --- | --- | --- |
| SC-001 | Login | Название среды, labels и начальная форма | PLANNED |
| SC-002 | Owner account management | Фактический доступ к управлению аккаунтами | PLANNED |
| SC-003 | Create user form | Роль/scope и валидные поля без secrets | PLANNED |
| SC-004 | User created | Реальная сохранённая запись пользователя | PLANNED |
| SC-005 | First login | Вход нового пользователя принятой процедурой | PLANNED |
| SC-006 | Password change | Результат изменения без раскрытия значений | PLANNED |
| SC-007 | Profile and logout | Собственный профиль, разрешённое действие выхода | PLANNED |
| SC-008 | Jobs navigation | Рабочий экран списка, доступный через меню | PLANNED |
| SC-009 | New draft form | Поля, ограничения, action create | PLANNED |
| SC-010 | Draft created | Persisted draft ID/revision и данные | PLANNED |
| SC-011 | Draft read after refresh | Данные получены сервером после новой загрузки | PLANNED |
| SC-012 | Draft update | Разрешённое изменение и новая revision | PLANNED |
| SC-013 | Draft reread | Подтверждённое сохранённое изменение | PLANNED |
| SC-014 | Draft delete | Осмысленное подтверждение удаления mutable entity | PLANNED |
| SC-015 | Deleted draft absent | Отсутствие записи после refresh/restart | PLANNED |
| SC-016 | Publication preview | Отдельный draft, фиксируемые данные и scope | PLANNED |
| SC-017 | Published draft locked | Event/snapshot reference и запрет дальнейших edit/delete | PLANNED |
| SC-018 | Event detail | Раздельные оси verification/availability/finality/delivery | PLANNED |
| SC-019 | Finalized/applied example | Фактический результат либо честное pending состояние | PLANNED |
| SC-020 | Streams and lane | Backlog/sequence/producer/scope, не глобальный порядок | PLANNED |
| SC-021 | Policy validation | Draft, preview и проверка полей | PLANNED |
| SC-022 | Policy activation/history | Новая version, прежние event deadlines сохранены | PLANNED |
| SC-023 | Control operation | Pause/resume/flush с точным status и target | PLANNED |
| SC-024 | Occurrences/attempts | История публикаций/повторов и точные значения | PLANNED |
| SC-025 | Gap/conflict fixture | Точная причина block, отсутствие SKIP | PLANNED |
| SC-026 | Recovery operation | Разрешённое действие и наблюдаемый результат | PLANNED |
| SC-027 | Cloud workspace A | Прочитанные из remote DB shared data | PLANNED |
| SC-028 | Cloud edit committed A | Record ID/new revision и подтверждённое сохранение | PLANNED |
| SC-029 | Cloud reread B | Другой физический device/session, та же новая revision | PLANNED |
| SC-030 | Cloud revision conflict | Stale write отвергнут, нет silent overwrite | PLANNED |
| SC-031 | Cloud outage | Явная недоступность, нет mock success | PLANNED |
| SC-032 | Benchmark setup | Реальные presets/workloads и environment | PLANNED |
| SC-033 | Benchmark dry-run | Manifest, limits, costs source и mode | PLANNED |
| SC-034 | Benchmark progress | Реальная фаза, event counters и runId | PLANNED |
| SC-035 | Benchmark result | Units, actual data, coverage, uncertainty/missing | PLANNED |
| SC-036 | Preset comparison | Сопоставимая методика и честные выводы | PLANNED |
| SC-037 | Research export | Config/release/seed/checksum связи | PLANNED |
| SC-038 | Mobile routes | Читаемый responsive UI и доступные controls | PLANNED |
| SC-039 | Validation/focus | Доступное пояснение ошибки и видимый focus | PLANNED |
| SC-040 | Role denied | Запрет без раскрытия чужих данных | PLANNED |
| SC-041 | Session expiry | Безопасный новый login, отсутствие ghost auth | PLANNED |
| SC-042 | Independent restore | Проверенный диапазон и восстановленная projection | PLANNED |
| SC-043 | Cloud saved view/note | Пользовательская запись, отделённая от immutable event | PLANNED |
| SC-044 | Logout complete | Сессия завершена, защищённый доступ прекращён | PLANNED |
| SC-045 | Optional AI explanation | Реальная модель, input/output и ссылки на deterministic metrics | OPTIONAL_NOT_IMPLEMENTED |

Если строка содержит два разных действия, их демонстрация в отчёте делится на два шага и два снимка либо набор кадров `a`/`b`. Нельзя ссылаться на одну общую картинку как на доказательство всех действий. SC-номер не равен номеру рисунка: номера рисунков назначаются по фактическому порядку вставки в отчёт, с обязательной ссылкой из текста. Требования к screenshot каждого шага и captions: [COURSE-2026, с. 12–13, 16].

## F.5. Протокол local CRUD

### Предусловия

Работает разрешённый local demo-producer с SQLite persistence; пользователь имеет нужную роль/scope; он открывает систему через UI. Используется отдельный уникальный fixture, чтобы удаление не затронуло общий эксперимент. Зафиксированы DB volume, release/config и отсутствие исходного `draftId`.

### Последовательность

1. Создать черновик A через UI, сохранить возвращённые `draftId` и revision.
2. Обновить страницу/новую сессию и открыть A; проверить ожидаемые поля.
3. Изменить разрешённое поле A через UI с текущей revision; сохранить подтверждённую новую revision.
4. Прочитать A заново; сравнить с сохранённым результатом.
5. Удалить A через UI; перечитать список и карточку, подтвердить отсутствие строки по предусмотренному контракту.
6. Перезапустить соответствующий сервис с тем же volume; A не возвращается. Дополнительная DB assertion подтверждает physical DELETE именно mutable row.
7. Создать отдельный B, опубликовать его штатным action, сохранить snapshot/eventId/outbox evidence.
8. Попытаться изменить и удалить B через штатный интерфейс/API; получить предусмотренный отказ, проверить сохранность signed history и business snapshot.
9. Повторить неясную mutation тем же idempotency key по контракту, не создавая нового business effect.

Выход: SC-009…SC-017, журналы requests без payload secrets, IDs/revisions, persistence assertion, отрицательный published-case. SQL является вспомогательной проверкой; основная демонстрация всех CRUD действий — через интерфейс. Метод соответствует COURSE-2026, с. 8, 13; техническая semantics определяется главой 24.

## F.6. Протокол cloud на двух устройствах

### Предусловия

Используется фактическая общая PostgreSQL на сервере приложения либо у провайдера (включая Supabase), приложение доступно по разрешённому HTTPS адресу, BFF имеет server-side least-privilege credential. На устройстве A и физически отдельном устройстве B доступны разрешённые аккаунты одного workspace/scope. Сервер и БД на A плюс клиент B — допустимая топология; третья машина не требуется. Два аккаунта не требуются сами по себе для межустройственной видимости; для access-control case применяется отдельный запрещённый scope. Подтверждение владельца от 29.11.2026 хранится отдельно в `coursework/evidence/two-machine-owner-confirmation.json`; оно не меняет происхождение прежних однокомпьютерных fixtures.

### Последовательность

1. Зафиксировать sanitized server/provider reference, роли машин A/B, schema/migration version и connection verification без пароля/URI secret.
2. На A прочитать исходную запись и revision; на B открыть её независимо и зафиксировать исходное значение.
3. На A выполнить разрешённое изменение через UI и дождаться подтверждённого commit/new revision.
4. На B обновить данные штатным refetch, получить новую revision и то же значение; не передавать ответ A напрямую в B.
5. Подтвердить, что authoritative запись находится в remote DB: server adapter/SQL evidence либо разрешённая provider console inspection, без публикации credentials.
6. Попытаться сохранить stale форму B; убедиться в version conflict, отсутствии silent overwrite и доступном пути получения актуального значения.
7. Попытаться прочитать/изменить запись из чужого scope; проверить запрет и отсутствие утечки полей/количеств.
8. Контролируемо сделать remote DB недоступной, повторить cloud action; зафиксировать явную ошибку и отсутствие fake persistence. Existing local event pipeline проверяется отдельно на неизменность инвариантов.
9. Восстановить связь, перечитать authoritative запись; проверить, что недоставленная mutation не была молча применена дважды.

Выход: SC-027…SC-031, device/session metadata, record ID и revisions, request correlation, cloud connection evidence, conflict/outage/access assertions. Реальные личные данные заменены учебными **до выполнения** сценария. Ретушь может скрывать идентификатор личного аккаунта, но не должна удалять признак ошибки или подменять host environment.

## F.7. Протокол проверки отчёта

| Блок | Проверяемое действие | Записываемый результат |
| --- | --- | --- |
| Титульный лист | Сопоставить подразделение/форму, реквизиты и source URL | Выбранная форма, дата, отсутствие вымышленных полей |
| Оглавление | Обновить headings/fields, пройти каждую запись | Правильный заголовок и номер физической страницы |
| Структура | Проверить девять элементов и содержание обязательных подразделов | Coverage table по22/23 |
| Иллюстрации | Пройти каждый шаг главы3 и его screenshot ID | Состояние совпадает с текстом и release, подпись/ссылка есть |
| UML/DB | Сверить схемы с code/migrations и прочитать в финальном размере | Нет устаревших полей/связей, две UML объяснены |
| Sources | Проверить first-citation order и фактическую поддержку claims | Report references и S-ID map согласованы |
| Код | Сверить excerpt с commit/path/hash и проверить secrets | Содержательный код, local/cloud присутствуют |
| Формат | Просмотреть весь rendered PDF по правилам23.4 | Постраничный список замечаний и исправления |
| Результаты | Сопоставить каждое число/вывод с run/test evidence | Target не назван measurement, отрицательные результаты сохранены |
| Целостность | Сравнить редактируемую/экспортную версии, зафиксировать hashes | Единственный submission candidate без старых вариантов под тем же именем |

При отсутствии подтверждённого факта пометка остаётся PLANNED/BLOCKED, а соответствующий текст не превращается в отчёт о состоявшемся действии. Библиографические данные не заполняются автоматически по догадке.

## F.8. Запись репетиции и финального статуса

```markdown
# Репетиция защиты BlobBus
Дата и часовой пояс:
Участники и роли:
Release commit / build digest:
Configuration / environment / cloud project reference:
Версии отчёта и презентации / checksums:
Фактическая длительность:

| Сценарий | PASS/FAIL/BLOCKED | Evidence | Проблема и исправление |
| --- | --- | --- | --- |
| Навигация и account lifecycle | | | |
| Полный local CRUD | | | |
| Публикация и immutable boundary | | | |
| Cloud на двух устройствах | | | |
| Gap/conflict/recovery | | | |
| Benchmark и raw export | | | |
| Вопросы об архитектуре/новизне/ограничениях | | | |

Новые вопросы и ответы, требующие уточнения:
Оставшиеся дефекты/ограничения:
Повторная проверка после исправлений:
Решение о готовности и ответственный:
```

Отдельная запись подачи и защиты заполняется только после соответствующих событий:

```markdown
# Фактическая подача и защита
Утверждённая тема:
Студент / группа / подразделение:
Подтверждённый слот и крайний срок подачи:
Поданный файл / checksum:
Фактическое время загрузки / подтверждение:
Фактическая дата защиты:
Замечания преподавателя:
Назначенные исправления и срок:
Фактический результат преподавателя:
Ссылка на исправленную версию и подтверждение, если требовались:
```

Таблица критериев показывает максимум по каждой строке, а не автоматически присуждённый балл. В собственной записи можно оценивать готовность, но окончательный результат, бонусы и применение ограничения резервного дня фиксируются по факту решения преподавателя. [COURSE-2026, с. 18–21]
