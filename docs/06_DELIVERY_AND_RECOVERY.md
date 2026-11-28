# 06. Доставка, повторы, восстановление и полнота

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

Детали хранения: [07_DATA_MODEL.md](07_DATA_MODEL.md). HTTP/SDK: [08_API.md](08_API.md), [09_SERVICES_AND_SDK.md](09_SERVICES_AND_SDK.md). Операционные шаги: [15_RUNBOOKS.md](15_RUNBOOKS.md).
