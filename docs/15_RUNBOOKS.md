# 15. Runbooks: диагностика и восстановление

**Версия:** 1.1.0. Эти процедуры задают обязательные CLI и эксплуатационные проверки. В текущей основной ветке реализован `pnpm ops -- ...`; точные параметры, права, operation receipts и exit codes приведены в [руководстве CLI](operations/OPERATOR_CLI.md), [Reader recovery](operations/READER_RECOVERY.md), [nonce replacement](operations/NONCE_REPLACEMENT.md) и [полном backup](operations/FULL_BACKUP.md). Значения в `<...>` — placeholders, не готовые credentials или реальные идентификаторы. Наличие команды не подменяет сетевое, эксплуатационное либо независимое release evidence.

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

Реализованные команды, DTO, права и результаты: [операторская инструкция RB-02](operations/NONCE_REPLACEMENT.md).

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

Rebuild выполняется в отдельном reader-only PostgreSQL cluster и сохраняет STOPPED/DENY_ALL target с immutable receipt. `--archive` и `--checkpoint-set` необязательны, но отсутствие signed bounds не даёт producer completeness. Compare экспортирует исходный Reader на том же точном finalized range и сохраняет полный streaming diff. [Подробные preconditions, provenance, повтор после неизвестного исхода и подготовка рабочей копии к переключению](operations/READER_RECOVERY.md).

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

Завершение процедуры означает восстановление конкретного проверенного свойства. Запущенный контейнер, принятый job, найденный txHash и отправленный ACK сами по себе не доказывают безопасное восстановление. Связанные требования и fault scenarios проверяются по [12_TEST_STRATEGY.md](12_TEST_STRATEGY.md) и [16_ACCEPTANCE.md](16_ACCEPTANCE.md).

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
