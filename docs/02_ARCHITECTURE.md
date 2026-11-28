# 02. Архитектура и границы компонентов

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

Local JobDraft API и remote workspace PostgreSQL включаются в полный R1. Их ownership, transport и transaction boundaries фиксирует [24_LOCAL_CRUD_AND_CLOUD](24_LOCAL_CRUD_AND_CLOUD.md). Producer остаётся владельцем локальной SQLite и подписания; BFF проксирует строго определённые команды, не принимает ключ из browser. Cloud хранит прикладные mutable metadata, не queue/nonce/cursor и не authoritative chain evidence.

Course-demo открывает HTTPS gateway двум устройствам, сохраняя DB/signer/internal APIs приватными. Local/cloud migration ledgers независимы; profile provisioning не является distributed transaction с созданием local account. Отказ cloud деградирует workspace UI, но не переводит события в INVALID и не останавливает reconciliation. Детальные diagram-as-code и пояснения двух видов UML находятся в [приложенииE](../appendices/E_UML_MODELS.md); общий flowchart выше остаётся дополнительной схемой компонентов.
