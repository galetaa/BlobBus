# BlobBus: аудит ядра, SDK и доставки, 3 декабря 2026 года

## 1. Объект проверки и границы результата

Проверен восстановленный checkout `main` на исходном коммите `ce36480c02c782b7158d0616b31c9a5eaa003796`, включая пользовательский runtime patch `5b06fb32988fbd71d775a267f1e06cb251fd9619`. Итоговый интеграционный commit создаёт ведущий исполнитель после объединения правок. Зона проверки: `packages/protocol`, `packages/chain`, `packages/sdk`, `contracts`, `apps/publisher`, `apps/reader`, `apps/demo-producer`, `apps/demo-consumer` и связанные сценарии эксплуатации.

Основание: `AGENTS.md`, `SPEC_BASELINE.md`, профильные главы 03/04/06/09/10/12/16, каталог требований 01, backlog 18, traceability 21, действующий код и исполняемые tests. `R1_STATUS.md` использован как перечень открытых вопросов, но не как доказательство корректности реализации. Frozen protocol, schema bytes, checksum-файлы, зависимости и lockfile не менялись.

Все результаты в разделе 4 получены в текущем сеансе. Исторические результаты из `infra/evidence` и `coursework/evidence` в эти PASS не включены. Успешные локальные проверки не объявлены квалификацией живого Ethereum, новой проверкой архивного восстановления на пользовательском стенде или полной приёмкой R1.

## 2. Найденный и исправленный дефект

### CORE-001. Неполная проверка identity в ответе Reader Event API

**Связь с ТЗ:** REQ-PROTO-001/014, REQ-SDK-001/002, REQ-SEC-001; BB-022/029; дополнительные негативные проверки к T-PROTO-002 и проверкам runtime DTO. Требование независимой проверки consumer и граница доверия REQ-SDK-018 сохраняются.

**До исправления.** `ReaderEventClient.get(eventId)` проверял форму ответа, совпадение внешнего `eventId`, app, chain и Registry. При этом он не пересчитывал EIP-712 digest из возвращённых metadata и `payloadHash` и не сверял производный `laneId`. HTTP 200 с исходным внешним ID и изменённым producer, sequence, predecessor, stream либо hash payload проходил. Такой ответ мог попасть в карточку события или проверки условий direct fallback. Это дефект проверки согласованности ответа SDK, а не утверждение, что локальный consumer можно было заставить применить неподписанное событие: consumer отдельно проверяет полный envelope.

**Исправление.** В `packages/sdk/src/reader-event.ts` после проверки domain восстанавливаются все поля Event, десятичные uint64 переводятся в `bigint`, затем общие функции `hashEvent` и `deriveLaneId` повторно вычисляют identity. Несовпадение даёт типизированную ошибку `ReaderEventFailure(503, 'READER_EVENT_MISMATCH')`. Форма wire API и eventId алгоритм не меняются, миграция данных не нужна.

**Разделение identity и validity.** Эта проверка не навязывает `verification=VALID`, не пытается доказать signature или Ethereum finality по одной metadata-карточке. `UNVERIFIED`, `CONFLICT` и `INVALID` остаются доступны для расследования, если ID соответствует заявленным полям. Положительный тест специально использует `sequence=0`: запись неприемлема для доставки, но её корректно идентифицированные forensic metadata можно просмотреть.

**Регрессия.** В `packages/sdk/test/reader-content.test.mjs` добавлен настоящий loopback HTTP fixture. Он использует закреплённый `expectedEventId` исходного envelope, поочерёдно подменяет девять signed metadata fields, `payloadHash` и `laneId`; отдельно проверяет app/Registry/chain mismatch и сохранение forensic состояний. До изменения production-кода тест завершился `Missing expected rejection`, после изменения прошёл.

Русскую подпись нового кода ошибки в `apps/dashboard/web/ui/api.ts` добавляет исполнитель dashboard. Основной BFF уже корректно передаёт `ReaderEventFailure` с безопасным статусом и кодом.

### CORE-002. Отсутствовали требуемые метрики каталога черновиков

**Связь с ТЗ:** REQ-CLOUD-017, §24.7; T-CLOUD-009/012, дополнение к проверкам эксплуатации. Пробел выявлен совместно с исполнителем dashboard/cloud, который добавляет общие определения метрик и собственные cloud collectors.

**До исправления.** HTTP producer имел общую instrumentation, но `telemetryFromEnvironment('demo-producer')` не получал collector; количество DRAFT/PUBLISHED и ошибки прикладных draft commands не экспортировались. UI pagination или счётчик только доступных одному actor записей не заменяли метрику приложения.

**Исправление в producer.** Новый `draft-metrics.ts` одной SQL-выборкой считает committed строки `job_drafts` для закреплённого app из manifest, независимо от владельца, и задаёт gauge для обоих состояний, включая ноль. Снимок во время незавершённой SQLite transaction отвергается, последний подтверждённый sample не заменяется provisional состоянием. Collector подключён к существующему защищённому metrics endpoint в `draft-service.ts`. Hook `onResponse` в `draft-api.ts` считает завершённые ошибочные HTTP commands четырёх конкретных route classes. Причины ограничены существующим vocabulary. Никаких actor/job/event IDs, titles, payload, DSN или tokens в labels нет.

**Семантика.** Gauge отражает durable rows; counter отражает HTTP attempts текущего процесса, сбрасывается при его замене, повтор отказавшего запроса тоже считается попыткой. Counter не заменяет durable business audit. Успех mutation, commit/rollback и receipt не зависят от этих метрик: сбор выполняется при отдельном scrape, счётчик обновляется после HTTP response.

**Проверки.** `draft-metrics.test.mjs` проверяет настоящую SQLite: два владельца, создание, публикация, физическое удаление, rollback и app isolation. Через настоящий Fastify pipeline проверены 409/422/403 для разных команд, сохранность revision/outbox при отказах, успешный publish, отсутствие подсчёта GET/unknown route/metrics requests, metrics auth и отсутствие чувствительных значений. Две новые проверки и смежные draft/store regressions прошли 14/14; настоящая PostgreSQL/HTTP draft API regression также прошла.

## 3. Содержательная сверка реализации

| Требования | Проверенная реализация | Найденное состояние и граница доказательства |
|---|---|---|
| REQ-PROTO-001..005/009/014; REQ-SDK-001..004 | Pure EIP-712/lane hashing, 65-byte low-s signatures, uint64 parsing, canonical ABI и 31-byte blob frame в `packages/protocol`; shared verifier | Реализовано; текущие vectors, ABI/frame, recovery backends, width/boundary tests проходят. Структурные ошибки batch отделены от ошибочных individual records. Frozen bytes не менялись. |
| REQ-CHAIN-001..004/010 | `BlobBusRegistry.sol`, OpenZeppelin EIP712/ECDSA, Foundry tests, reader ABI checker | Реализовано; текущий Foundry suite проходит. Проверяются точный digest/ABI, blob cardinality, порядок ошибок, checkpoint signature и calldata hash. Это не deployment текущего candidate в живую сеть. |
| REQ-REL-001; REQ-SDK-011/012 | SQLite producer business/outbox/lane-head transaction, persisted digest, post-commit signing, immutable retry в `apps/demo-producer` | Реализовано; текущие SIGKILL/concurrent writer/backup/prefix tests проходят. Новый retry не генерирует payload, sequence или timestamp заново. |
| REQ-REL-002; REQ-SDK-012/013 | Publisher durable admission, immutable receipt/deadline, runtime HTTP checks, full-jitter retry в `apps/publisher` и `packages/sdk/src/index.ts` | Реализовано; forensic content не заменяет admission receipt. Текущий полный publisher PostgreSQL suite проходит 36/36. |
| REQ-REL-003..007/015; REQ-SDK-007..009/014/015 | Persist-before-broadcast, nonce families, fee-only replacement, reconcile всех tx hashes, head/receipt binding и durable direct journal | По коду реализовано; current SDK direct tests проходят, включая lost reply, restart, UNKNOWN, неподходящего payer, duplicate policy, reservation и blob sidecar. Live отправку/replacement и восстановление stale publisher необходимо привязать к итоговому release на стенде. |
| REQ-PROTO-005..011; REQ-CHAIN-007/008/012; REQ-REL-009/011/012/013 | `HeaderScanner`, receipt/log/tx binding, independent retrieval/KZG, projections, signed checkpoint evaluator | Реализовано; текущий PostgreSQL suite reader 7/7 и отдельные recovery/retrieval/restart проверки проходят. Reader не импортирует publisher persistence; gap, conflict, unavailable, finality и verification являются отдельными состояниями. Нужен свежий реальный A2/A8/A9 прогон с изоляцией reader и полным evidence. |
| REQ-REL-008/009/010/014; REQ-SDK-016..019 | `verifyDelivery`, `applyDelivery`, SQLite inbox/position/business/cursor/ACK-intent transaction, independent payload/signature check, external-effect outbox | Реализовано; текущие crash/full-disk/repeated ACK/duplicate/gap/conflict/handler/external-effect tests проходят. External HTTP effect гарантирует единственность только при idempotent downstream; claim о global exactly-once не добавлялся. |
| REQ-SDK-018; REQ-SEC-001/002/017 | Consumer повторяет envelope verification, finality поступает от выбранного Reader; SDK get теперь сверяет identity metadata | Исправлена конкретная недопроверка в SDK. Это не Ethereum light client и не криптографическое доказательство canonicality по EventView. |

В проверенных production-каталогах не обнаружены TODO/stub, заменяющие требуемые основные core flows. Это результат содержательной выборочной проверки, а не доказательство отсутствия всех возможных ошибок и не замена полной gate matrix.

## 4. Выполненные проверки

Среда: Linux x86_64; Node `22.21.1`, pnpm `10.18.3`, PostgreSQL server/client `17.12`, восстановленные закреплённые зависимости. Инструменты доступны после `source ../r1-2026-12-03/env.sh` из корня checkout. PostgreSQL suites используют отдельные временные кластеры, TCP loopback и SCRAM.

| Команда | Фактический результат |
|---|---|
| `node --test --test-name-pattern='reader event metadata' packages/sdk/test/reader-content.test.mjs` до production fix | **Ожидаемый FAIL**, exit 1, `Missing expected rejection`: воспроизведено принятие HTTP 200 с подменённым producer. |
| `pnpm --filter @blobbus/sdk run build` после fix | **PASS**, exit 0, TypeScript build. |
| `node --test packages/sdk/test/reader-content.test.mjs packages/sdk/test/direct.test.mjs` | **PASS 8/8**, без skips, exit 0. |
| `pnpm exec eslint packages/sdk/src/reader-event.ts packages/sdk/test/reader-content.test.mjs` | **PASS**, exit 0. |
| `node --test packages/protocol/test/*.test.mjs packages/chain/test/*.test.mjs apps/demo-producer/test/store.test.mjs apps/demo-consumer/test/consumer.test.mjs apps/demo-consumer/test/handler.test.mjs apps/demo-consumer/test/external-effect.test.mjs` | **PASS 28/28**, без skips, exit 0. Полный TAP: `core-unit.log` рядом с этим файлом. |
| `pnpm --filter @blobbus/contracts test:contracts` | **PASS 6/6**, включая 256 fuzz cases calldata; reader ABI checker exit 0. |
| `pnpm --filter @blobbus/contracts vectors` | **PASS 2/2** Appendix C. Эти два теста также входят в предыдущий suite; при подсчёте уникальных tests не суммировать повторно. |
| `pnpm --filter @blobbus/demo-producer run build`; targeted ESLint для `draft-metrics.ts`, `draft-service.ts`, `draft-api.ts`, `draft-metrics.test.mjs` | **PASS**, exit 0. |
| `node --test apps/demo-producer/test/draft-metrics.test.mjs apps/demo-producer/test/drafts.test.mjs apps/demo-producer/test/store.test.mjs` | **PASS 14/14**, exit 0; `core-producer-metrics.log`. Store tests также входят в ранний core suite, не суммировать их повторно как уникальные. |
| `pnpm --filter @blobbus/publisher --filter @blobbus/reader run build` | **PASS**, exit 0. |
| Из `apps/publisher`: `bash ../../packages/db/test/postgres.sh ../../apps/publisher/test/*.test.mjs` | **PASS 36/36**, exit 0; `core-publisher-integration.log`. Реальные PostgreSQL/signatures/KZG, RPC fixtures. |
| Из `apps/reader`: `bash ../../packages/db/test/postgres.sh ../../apps/reader/test/*.test.mjs` | **PASS 7/7**, exit 0; `core-reader-integration.log`. |
| `bash packages/db/test/postgres.sh ../../apps/reader/test/retrieval-precondition.mjs` | **PASS 1/1**, exit 0; `core-retrieval-precondition.log`. |
| `bash packages/db/test/postgres.sh ../../apps/reader/test/recovery-operations.mjs` | **PASS 1/1**, exit 0; `core-recovery-operations.log`. |
| `bash packages/db/test/postgres.sh ../../apps/reader/test/reader-restart.mjs` | **PASS 1/1**, exit 0; `core-reader-restart.log`. В этом fixture readiness 1.642 s; это измерение данного запуска, не полный NFR стенд. |
| `bash packages/db/test/postgres.sh ../../apps/reader/test/consumer-restart.mjs` | **PASS 1/1**, exit 0; `core-consumer-restart.log`. В этом fixture readiness 0.556 s; это измерение данного запуска, не полный NFR стенд. |
| `bash packages/db/test/postgres.sh ../../apps/demo-producer/test/integration/draft-api.test.mjs` | **PASS 1/1**, exit 0; `core-draft-api-integration.log`. |

Docker/живые EL/CL в данном сеансе не запускались. PostgreSQL интеграция и процессные рестарты выполнены с настоящими локальными БД; ответы Ethereum в этих suites являются управляемыми fixtures.

## 5. ТЗ на оставшуюся стендовую квалификацию core

### 5.1. Общее условие приёмки

Исполнитель работает с финальным Git commit после интеграции исправлений. В каждый result входят commit, source/build hashes, config/application/schema/deployment digests, версии Node/pnpm/Foundry/solc/PostgreSQL/EL/CL/KZG, network genesis, Registry, фактическое время, команды, exit codes, test IDs, PASS/FAIL/BLOCKED и пути к evidence. Исторический PASS не переносится на новый commit молча.

Все публикации ниже выполняются в выделенной disposable private Electra с тестовыми средствами. Данные работающего пользовательского приложения не очищаются. Повтор interrupted публикации использует тот же genesis, Registry, журнал sender и исходные signed bytes. При неизвестном consumed nonce sender остаётся HALT до reconciliation.

Для отдельного квалификационного запуска нужны Docker, Kurtosis `1.23.0`, PostgreSQL server/client utilities согласованной версии, Foundry/solc из проекта, `jq`, `curl`, `openssl`, Chromium закреплённого Playwright и нативный C/C++ toolchain для c-kzg. Для fault fsync нужна работоспособная Linux ptrace/strace injection; для archive сценариев нужен MinIO по закреплённому `packages/archive/README.md`. `pnpm install --frozen-lockfile` и установка `infra/m0` обязательны. Произвольные обновления версий для получения зелёного результата запрещены; новая комбинация проходит свою M0 qualification.

Установленный `local-demo` с fixture источником не подтверждает live blob/retrieval/finality. Допустимая клиент-серверная топология определяется исходной задачей и согласованной установкой; отдельного нового требования о количестве физических компьютеров этот раздел не вводит.

### 5.2. STAND-CORE-01: поддерживаемая сеть и настоящий blob path

**REQ/Tests:** REQ-CHAIN-005/006/011/012, REQ-SEC-008/012; BB-001/002/013/024/032; T-CHAIN-001/003/008/009/010; G0/G3.

Из корня checkout:

```bash
pnpm install --frozen-lockfile
pnpm --dir infra/m0 install --frozen-lockfile
pnpm build
pnpm test:contracts
pnpm protocol:vectors
bash infra/m0/run.sh
pnpm test:dev:electra
```

`infra/m0/run.sh` создаёт собственную новую сеть, получает type-2 и type-3 receipts, извлекает полный blob через CL, проверяет commitment/versioned hash/KZG и точные bytes. `pnpm test:dev:electra` отдельно выполняет application flow с Registry, browser JobDraft, durable admission, sender, независимым reader, consumer и ACK. Естественная финальность ожидается, она не заменяется количеством confirmations или HTTP fixture.

**PASS:** chain/genesis/Registry/codehash/domain совпадают с фактическим deployment; type-2 input и type-3 full blob доступны и независимо связаны с receipt/block/log/tx; до finality отсутствует consumer business effect, после finality один commit и ACK; execution/blob fee ledger соответствует receipt, reserved amount освобождён только по допустимому исходу.

**Evidence:** public `result.json`, capabilities, deployment verification, application result, before-finality observation, finalized receipt, извлечённые commitment/hash/byte length, consumer event/localCommitId/cursor/ACK, cost calculation. Для поддерживаемой fork boundary выполнить before/at/after activation либо явно ограничить compatibility manifest единственным поддерживаемым fork. Unsupported Fulu/PeerDAS сочетание не отмечать поддерживаемым по результату Electra.

### 5.3. Общая подготовка сети для 60-событийных сценариев

Для каждого из следующих сценариев используется свежая сеть и новый каталог. A2, A3, DIRECT и CHECKPOINTS/A8 не смешиваются в одном reused fixture. Внутри выбранного сценария retries и restart сохраняют исходный каталог.

Следующая последовательность соответствует `contracts/README.md` и существующим исполняемым скриптам:

```bash
export BB_DEVNET_DIR="$(node infra/m0/prepare-devnet.mts --second-publisher)"
bb_qualification_enclave="$(basename "$BB_DEVNET_DIR" | tr '[:upper:]' '[:lower:]')"
kurtosis run --enclave "$bb_qualification_enclave" \
  --args-file "$BB_DEVNET_DIR/config.yaml" \
  github.com/ethpandaops/ethereum-package@5.0.1 >/dev/null 2>&1
export M0_EL="http://127.0.0.1:$(kurtosis port print --format number "$bb_qualification_enclave" el-1-geth-lighthouse rpc)"
export M0_CL="http://127.0.0.1:$(kurtosis port print --format number "$bb_qualification_enclave" cl-1-lighthouse-geth http)"
export BB_GENESIS_HASH="$(curl -fsS -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["0x0",false]}' \
  "$M0_EL" | jq -er '.result.hash')"
```

До deployment дождаться первого неoptimistic Electra execution payload: `GET /eth/v2/beacon/blocks/head` должен возвращать `version=electra`, `execution_optimistic=false`, положительный `execution_payload.block_number`. Использовать bounded ожидание, как в `infra/m0/run.sh`; по timeout сохранить FAIL/BLOCKED, не продолжать с пустым head.

```bash
node contracts/scripts/deploy.mts >"$BB_DEVNET_DIR/manifest.tmp"
mv "$BB_DEVNET_DIR/manifest.tmp" "$BB_DEVNET_DIR/manifest.json"
node contracts/scripts/verify.mts "$BB_DEVNET_DIR/manifest.json"
```

После scenario capture остановить только собственный enclave:

```bash
kurtosis enclave stop "$bb_qualification_enclave"
```

Рабочий `BB_DEVNET_DIR` содержит секретные credentials и SQLite/PG journals. В общий evidence bundle включаются только отобранные проверенные public reports; полный рабочий каталог не публикуется. Исходные журналы сохраняются закрыто до окончания разбора UNKNOWN и проверки воспроизводимости.

### 5.4. STAND-CORE-02: A2 и независимое восстановление

**REQ/Tests:** REQ-ACC-003, REQ-REL-001/002/008/009/012, REQ-SDK-010/011/016/017/020; T-REL-001/002/008/009/015, T-DATA-004; G2/G3.

На подготовленной свежей сети:

```bash
BB_QUALIFY_SCENARIO=A2 bash apps/publisher/test/qualify-dispatch.sh
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
cp "$BB_DEVNET_DIR/consumer-a2.json" "$BB_DEVNET_DIR/consumer-a2-first.json"
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node apps/reader/test/compare-a2.mjs \
  "$BB_DEVNET_DIR/publisher-a2.json" \
  "$BB_DEVNET_DIR/consumer-a2-first.json" \
  "$BB_DEVNET_DIR/consumer-a2.json"
```

Каждый вызов PostgreSQL harness создаёт новый isolated cluster; повторный consumer начинает с собственной пустой SQLite. Sender journal уже остановлен; reader runtime получает только собственные credentials и sources.

**PASS:** 3 producers × 2 lanes × 10 events, 60 уникальных identity, 60 inbox и localCommitId, 6 contiguous cursors на sequence 10, 18 COMPLETED и 6 CREATED jobs, 18 consumed units. Два независимых восстановления дают одинаковые `(lane, sequence, eventId)` и бизнес-проекцию. Потеря первого ACK response сохраняет прежний commitId и не повторяет business effect. SQL permission check доказывает отсутствие права reader на publisher schema. Сетевой/процессный аудит подтверждает отсутствие publisher DB credentials у reader.

**Evidence:** три JSON из команды compare, отдельные receipt/commitment observations, grants assertions, captured service environment allowlist без secrets, checksums. Эталон business SHA берётся из `fixtures/gpu-acceptance/expected.json`; не подменять его новым рассчитанным значением, чтобы скрыть расхождение.

### 5.5. STAND-CORE-03: A3 и direct fallback

**REQ/Tests:** REQ-PROTO-007/012, REQ-REL-003..006, REQ-SDK-008/009/012/014/015; T-PROTO-004/012, T-REL-003..006; BB-029.

**A3, свежая сеть с `--second-publisher`.** Перед `qualify-a3.sh` не запускать отдельный consumer: скрипт сам создаёт живую baseline подписку и сохраняет одну SQLite для обеих фаз.

```bash
BB_QUALIFY_SCENARIO=A2 bash apps/publisher/test/qualify-dispatch.sh
bash apps/publisher/test/qualify-a3.sh
node apps/reader/test/compare-a3.mjs capture "$BB_DEVNET_DIR" "$BB_DEVNET_DIR/a3-report.json"
node apps/reader/test/compare-a3.mjs verify "$BB_DEVNET_DIR/a3-report.json"
```

**PASS A3:** тот же набор из 60 подписанных envelopes через BLOB и CALLDATA, два отдельных payer/journal, 120 finalized occurrences, 60 logical events и 60 неизменных localCommitId, тот же cursor/business digest, 0 дополнительных deliveries после повтора. Оба реальных сетевых расхода учтены, actual fee рассчитан по receipt, не по fee caps.

**DIRECT, другая свежая сеть с `--second-publisher`:**

```bash
BB_QUALIFY_SCENARIO=DIRECT bash apps/publisher/test/qualify-dispatch.sh
BB_QUALIFY_SCENARIO=DIRECT bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node apps/reader/test/compare-direct.mjs capture "$BB_DEVNET_DIR/direct-proof.json"
node apps/reader/test/compare-direct.mjs verify "$BB_DEVNET_DIR/direct-proof.json"
```

**PASS DIRECT:** отдельный durable direct sender публикует исходные signatures/payload/eventIds при явной политике допуска paid duplicate. Поздняя публикация основного publisher даёт второе occurrence и второй расход, но не второй локальный эффект. Unknown upstream response не превращается в «publisher точно не принял». Проверить disabled automatic fallback по умолчанию, ограничения budget/gas/fee, payer separation, неподходящий predecessor и типизированный отказ при противоречивой Reader metadata.

### 5.6. STAND-CORE-04: A8/A9, archive и signed checkpoint prefix

**REQ/Tests:** REQ-PROTO-005/011, REQ-CHAIN-012, REQ-REL-012/013, REQ-SDK-010/021; T-REL-012..015, T-PROTO-016/017; BB-030/032/040/041.

На свежей сети, с установленным и закреплённым MinIO по `packages/archive/README.md`:

```bash
BB_QUALIFY_SCENARIO=CHECKPOINTS bash apps/publisher/test/qualify-dispatch.sh
BB_QUALIFY_SCENARIO=CHECKPOINTS bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node packages/archive/test/with-minio.mjs bash apps/publisher/test/qualify-archive.sh
node apps/reader/test/compare-archive.mjs capture "$BB_DEVNET_DIR/checkpoint-proof.json"
node apps/reader/test/compare-archive.mjs verify "$BB_DEVNET_DIR/checkpoint-proof.json"
```

**PASS:** шесть producer-signed checkpoints на sequence 10 включены и finalized; все расходы relay учтены. При пустых reader/consumer и недоступном publisher DB сетевое тело и оба archive endpoints искусственно недоступны: checkpoints `FINALIZED_UNRESOLVED`, точный gap 1..10 каждой lane, 0 inbox/business effects, 0 перескочивших cursors. Повреждённая архивная копия отвергается как CORRUPT с evidence, исправная копия проходит KZG/versioned-hash/chain binding. После восстановления получены исходные 60 eventId, 6 cursors, business digest и шесть `SATISFIED` prefixes. Проверка полноты ограничена этими checkpoint, неизвестный хвост не объявляется полным.

Сценарий с управляемыми HTTP outage отвечает за отказ retriever. Отдельно выполнить restore из фактической backup-копии архива и независимый reader rebuild по `docs/operations/READER_RECOVERY.md`; сохранившийся рядом live bucket не заменяет проверку восстановления резервной копии. Для реального deployment зафиксировать источник, retention и ownership каждой независимой копии.

### 5.7. STAND-CORE-05: сбои, replacement и stale restore

**REQ/Tests:** REQ-REL-001..005/007/008/010/014/015, REQ-SDK-007..009/016/017/019; T-REL-001..011/016/017, T-DATA-006; G5.

```bash
pnpm test:fault
pnpm test:restart:reader
pnpm test:restart:consumer
pnpm test:replacement
pnpm test:dr:electra
```

Первые четыре группы используют настоящие local stores/process restart и управляемые RPC fixtures; результат не выдаётся за live Ethereum replacement. `test:dr:electra` отдельно проверяет восстановление stale sender на настоящей private Electra.

Обязательные assertions: до commit нет durable 202/ACK; после commit повтор возвращает прежние eventId/deadline/commitId; raw signed bytes и hash сохранены до send; потеря RPC reply оставляет UNKNOWN; reconcile проверяет все replacement hashes; payload, blob, nonce, recipient, value и gasLimit не меняются при fee replacement; stale lease не меняет новый durable state; nonfinal reverted receipt после reorg не остаётся finalized expense; UNKNOWN consumed nonce останавливает sender и не выдаёт фиктивную финальность события; DLQ после заданных failures не сдвигает cursor; внешняя HTTP-команда с потерянным reply не повторяет effect только при downstream idempotency.

Выполнить live fee replacement на disposable private Electra: задержать включение исходной pending transaction, получить plan через существующие `pnpm ops -- attempts replacement-plan`, применить `replacement-apply` с теми же plan/revision/reason, дождаться реального canonical receipt одного hash family. Сохранить сравнительную таблицу immutable fields всех поколений, fee caps, delta reservations, pending/mined/finalized observations и окончательный ledger. Настройки txpool/blobpool клиента входят в evidence; успешный HTTP fixture не доказывает принятие bump действующим Geth.

Полный перечень fault boundaries из §12.3.3 (`outbox`, `admission`, `attempt`, RPC accepted-before-reply, receipt-before-persist, reader cursor, consumer-before-ACK, archive-after-upload) сверить с фактической matrix. Для каждой обязательной комбинации kill/lost reply/retry должен быть наблюдаемый durable assertion и restart, а не только общий PASS wrapper.

### 5.8. STAND-CORE-06: A7 и граница неподтверждённой live reorg квалификации

**REQ/Tests:** REQ-CHAIN-008, REQ-REL-011, REQ-SEC-017; T-CHAIN-006/007; G3/G5.

В текущем репозитории найдены substantive scanner/projection/reader-restart tests с реальной PostgreSQL и управляемыми RPC. Они моделируют pre-final branch change и finalized contradiction. Отдельный готовый launcher, создающий competing branch в настоящем Geth/Lighthouse, в `infra/m0`, `scripts` и core test harness не найден. Поэтому существующий `pnpm test:fault` нельзя назвать новым подтверждением живого EL/CL reorg.

**Работа на стенде:** подготовить изолированный, воспроизводимый reorg harness для выбранных закреплённых EL/CL. Он должен получать две реально произведённые нефинальные ветви с общим предком и подтверждать изменение canonical head, а не только переписывать JSON в responder. Способ управления private devnet, topology, fork choice и recovery фиксируются в сценарии; публичная сеть и пользовательская production БД не используются. Сохранить seed/config, точные команды, блоки обеих ветвей и trace переключения.

**Порядок:** опубликовать signed event в ветви A; дождаться INCLUDED при ещё нефинальном anchor; удостовериться, что consumer не применил его; переключить canonical branch на B; запустить штатные scan/retrieve/project workers; при необходимости повторно включить те же signed bytes в B и дождаться finality.

**PASS:** orphan occurrence A остаётся evidence; scan cursor возвращается к общему предку без пропуска диапазона; event content не удаляется; подтверждённая occurrence B даёт ровно один consumer effect после finality; cost/nonce receipts пересогласованы. Отдельный deterministic finalized-anchor contradiction даёт durable HALT, safe diagnostics и запрет применения/опасных writes, без автоматического выбора победителя. Для этого негативного случая не нужно и нельзя изображать нарушение консенсусной safety живой сети; инъекция contradictory trusted-source response должна быть честно обозначена.

### 5.9. Завершение квалификации

Обязательные PASS относятся к одному определённому release candidate либо содержат обоснованную совместимость неизменённых components с более ранним evidence. Новая SDK identity regression входит в release checks. При изменении runtime во время стендовой работы повторяются затронутые сценарии. FAIL/BLOCKED с недоступным Docker, CL, архивом, PostgreSQL, ptrace или unsupported fork сохраняется как открытый пункт; не подменяется screenshot, offline replay старого JSON или fixture mode.

Core acceptance не закрывает NFR, research campaign, UI/cloud, SBOM/security, release/backup handover. Эти направления ведутся отдельными исполнителями и интегрируются в общий план R1.
