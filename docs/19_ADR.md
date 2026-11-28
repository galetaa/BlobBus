# 19. Реестр архитектурных решений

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
