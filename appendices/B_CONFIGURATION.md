# Приложение B. Словарь конфигурации и исходные значения

Ниже перечислены **проектные defaults**, не измеренные параметры сети. Имена logical keys обязательны для документации; реализация может использовать JSON/YAML representation, генерируя один shared schema. ENV secrets/paths определены в [14_DEVOPS.md](../docs/14_DEVOPS.md). Unknown fields запрещены. После bootstrap неизменяемые поля нельзя редактировать UI policy API.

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

Новые настройки CLOUD_ENABLED/PROVIDER/DATABASE_URL/MIGRATION_DATABASE_URL/PROVISION_DATABASE_URL/TLS_CA_FILE/POOL_MAX/CONNECT_TIMEOUT_MS/STATEMENT_TIMEOUT_MS/HTTP_TIMEOUT_MS/POLL_INTERVAL_MS/INSTALLATION_ID, COURSE_DEMO_ORIGIN, JOB_DRAFT_MAX_PER_APP и JOB_DRAFT_BODY_MAX_BYTES нормированы [главой24](../docs/24_LOCAL_CRUD_AND_CLOUD.md). Секреты не сериализовать в public manifest; сохранять только факт наличия, безопасный config hash и версии schemas. Coursework metadata (approvedTopic,studentName,group,institute,defenseSlot,reportUploadDeadline,reportFreeze,rehearsalDate) имеет явные UNKNOWN до подтверждения; не использовать их как runtime auth grants.

`cloud-enabled=false` означает dev-профиль с неполным course readiness. `true` требует реального remote endpoint и safe credentials, fail-closed workspace authorization. Нельзя незаметно заменять remote DB локальной при outage. Optional AI capability=false по умолчанию; при выборе отдельные model/provider/prompt version/budget/timeouts без вмешательства в protocol state.
