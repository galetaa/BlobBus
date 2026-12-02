# Reader: пересканирование, GAP и независимое восстановление

Реализует REQ-OPS-035/036/041, BB-041/055/056 и RB-05/06/11. Использует [общую операторскую сессию](OPERATOR_CLI.md). Scan coverage, доступность bytes, validity, finalized occurrence и доказанный producer prefix выводятся отдельно.

## 1. Пересканировать известную finalized историю

```bash
pnpm ops -- reader rescan --from-block '<first>' --to-block '<last-finalized>' \
  --dry-run --reason '<incidentId>'
pnpm ops -- reader rescan --from-block '<first>' --to-block '<last-finalized>' \
  --apply --expected-revision '<scanRevision>' --reason '<incidentId>' --no-wait
pnpm ops -- operation get --kind reader --id '<operationId>' --json
```

Сервис проверяет app, текущую scan revision, диапазон после deployment и не позднее сохранённого finalized block. Одна операция охватывает максимум 10000 blocks, имеет TTL 10 минут и исполняется окнами по 32 blocks. Для большего диапазона нужны последовательные операции с новыми observed revisions. Preview без явных границ предлагает deployment block и первые доступные 10000 finalized blocks; apply требует явно повторить обе границы.

Один контекст допускает одну незавершённую recovery operation. Worker берёт generation/lease, проверяет её перед commit и фиксирует progress CAS. Устаревший worker не завершает новую generation. После restart уже просмотренное окно безопасно обрабатывается повторно: уникальные occurrences и исходные eventIds сохраняются.

`SCAN` вновь читает batch/checkpoint logs и настоящие receipts, сверяет canonical/finalized saved headers, parent links и log binding. Затем `VERIFY` ждёт штатные retrieval, event projection и checkpoint workers. Успех означает завершение запрошенной проверки; отсутствующие bytes/invalid content не маскируются как успешное восстановление. Нефинальный reorg обрабатывает обычный scanner; ручной rescan не переписывает финальность, scan cursor, deliveries либо ACK cursor. Finalized contradiction переводит Reader в HALT.

## 2. Восстановить GAP

```bash
pnpm ops -- lanes inspect --lane '<laneId>' --json
pnpm ops -- reader recover-gap --lane '<laneId>' --from-block '<first>' --to-block '<last-finalized>' \
  --dry-run --reason '<incidentId>'
pnpm ops -- reader recover-gap --lane '<laneId>' --from-block '<first>' --to-block '<last-finalized>' \
  --apply --expected-revision '<scanRevision>' --reason '<incidentId>'
pnpm ops -- checkpoints verify --lane '<laneId>' --checkpoint '<checkpointId>' --json
```

Lane должна иметь реальный `first_gap` либо unresolved finalized checkpoint. CONFLICT не разрешается GAP recovery. После поиска predecessor проходят обычные подпись/domain/schema/sequence/previousEventId/finality проверки; cursor не переносится через пропущенную позицию. `UNRESOLVED`, `RECOVERY_GAP_UNRESOLVED` и отсутствие bytes являются отрицательными результатами. Checkpoint не синтезирует отсутствующие события.

## 3. Закрепить набор producer checkpoints

Для проверки producer completeness нужен точный внешний набор checkpoints. Создайте owner-only JSON file:

```json
{
  "format": "blobbus-recovery-checkpoint-set-v1",
  "applicationSha256": "<64 hex без 0x>",
  "checkpoints": [
    { "laneId": "0x<64 hex>", "checkpointId": "0x<64 hex>" }
  ],
  "subscriptions": ["<UUID локальной consumer subscription>"]
}
```

Набор содержит 1–1000 различных checkpoints и не более 1000 различных subscriptions. В `recovery verify` перечисляются **все** subscriptions восстановленного локального consumer; пропуск имеющейся subscription отклоняется. Независимый Reader rebuild использует пары `laneId/checkpointId`, не переносит subscriptions и не заявляет проверку consumer. Для rebuild без consumer допустим пустой `subscriptions`.

Успех до выбранного prefix не доказывает глобальную полноту всех producer событий, существование более позднего checkpoint либо выполнение физического GPU вычисления.

## 4. Перестроить Reader в отдельном каталоге

Понадобятся PostgreSQL 17 server/client utilities, собранный Reader, pinned application/schema/deployment и EL/CL URL files. Родитель destination принадлежит оператору и закрыт `0700`; сам destination ещё не существует. RPC источники могут предоставлять историческую calldata/receipts; для blob за пределами сетевого хранения передайте восстановленный независимый raw archive.

```bash
pnpm ops -- reader rebuild-plan --target '<новый точный каталог>' \
  --to-finalized '<целевой canonical finalized block hash>' \
  --archive '<raw archive directory>' --checkpoint-set '<checkpoints.json>' --dry-run
pnpm ops -- reader rebuild --plan '<planId>' --apply \
  --expected-revision '<тот же planId>' --reason '<incidentId>'
pnpm ops -- operation get --kind reader-rebuild --target '<тот же каталог>' --id '<operationId>'
```

`--archive` и `--checkpoint-set` необязательны. Без archive используется сетевой retriever; недоступный исторический blob остаётся UNAVAILABLE. Без checkpoint set результат и durable receipt явно имеют `verificationScope=CANONICAL_RANGE_ONLY`, `checkpointComplete=false` и `signedPrefixCompleteness=NOT_VERIFIED`: успешная операция означает проверку scanned canonical range и наблюдённых публикаций. С непустым набором scope равен `REQUESTED_SIGNED_PREFIXES`; успех требует проверки всех выбранных подписанных границ. Ни один из вариантов не обещает глобальную producer completeness. Файл плана закрепляет application/deployment bytes, обе endpoint file hashes, raw archive inventory, target, actor, profile, origin и целевой block hash. На apply pin проверяется снова.

Нативный helper создаёт **новый reader-only PostgreSQL cluster**. В нём нет publisher/control schemas, publisher dump, production DB URL или signer. Администратор только создаёт групповые роли, мигрирует Reader и provision context; scan/retrieval/projection выполняются отдельным login с правами `bb_reader`, без ownership, superuser, CREATE ROLE/DB и BYPASSRLS. Worker получает scrubbed environment и только явно закреплённые источники. Ключи подписи не передаются.

Начало full rebuild — Registry deployment block. EL/CL согласуются до и после работы, target остаётся canonical и finalized. Окна scanner ограничены 32 blocks, общий предел выполнения — четыре часа; это технический timeout, не доказательство RTO на целевом deployment. Проверяются точные transaction/receipt/log bindings, full blob KZG/versioned hash, framing, ABI, signatures, authorization, schemas, deduplication и checkpoint-bound prefix. Internal calls не восстанавливаются через недоказанный trace.

Для native TCP укажите `BB_PG_RESTORE_TRANSPORT=tcp`. Временный сервер слушает только loopback, использует случайный SCRAM password и ограниченный HBA; libpq требует SCRAM. По умолчанию используется закрытый Unix socket. После работы временные passwords/URL copies удаляются, runtime login удаляется, администратор теряет password и LOGIN, кластер останавливается и HBA становится deny-all.

В новом target остаются:

| Файл/каталог | Содержимое |
|---|---|
| `postgres/data` | Остановленная БД `bb_rebuild`, только Reader schema |
| `postgres/result.json` | Итог, counters, checkpoint assessment, EL/CL anchors, elapsed time |
| `postgres/reader-index.jsonl` | Нормализованные identities/occurrences для сравнения; при раннем FAILED может отсутствовать |
| `configuration` | Точные application, схемы и deployment; без endpoint credentials |
| `manifest.json` | Range, pins, sourceId, requested checkpoints и итог |
| `operator-receipt.json` | Actor/command/plan/target binding и SHA inventory всех остальных bytes |

`VERIFIED` и `INCOMPLETE` различаются явно. FAILED/INCOMPLETE namespace сохраняется для расследования с отрицательным operation status; «индекс создан» не равнозначно восстановленной полноте. Повтор matching command возвращает исходную receipt. При существующем target с потерянной receipt возвращается `UNKNOWN_REQUIRES_INSPECTION`; overwrite/rebuild поверх него не выполняется. После неожиданной остановки проверьте `.reader-rebuild-*.lock` в закрытом parent: там закреплён staging path. Каталог работающего частного PostgreSQL автоматически не удаляется.

## 5. Сравнить identities и occurrences

```bash
pnpm ops -- reader compare --left current --right '<rebuilt target>' \
  --output '<новый полный diff.jsonl>' --json
pnpm ops -- reader compare --left '<первый rebuilt target>' --right '<второй rebuilt target>' --json
```

`current` читает исходную БД runtime-ролью Reader в repeatable-read snapshot. Две копии должны совпадать по app/domain/manifest и **точному** finalized диапазону/hash; разные диапазоны не сравниваются по случайному пересечению. Current Reader может быть просмотрен дальше — экспорт всё равно ограничен диапазоном rebuilt target.

Индекс содержит publication identities/advertised metadata/availability, event identities, все occurrences и checkpoint statements/signatures. DB-local UUID и timestamps не участвуют. Порядок, число записей, секции и SHA-256 потока проверяются. Изменение availability или classification также является различием. Полный streaming merge перечисляет ADDED/REMOVED/CHANGED; JSON response показывает первые 100 отличий и полный счётчик. `--output` содержит **все** отличия с обоими значениями, checksum и footer. Отсутствие различий возвращает MATCH; DIFFERENT — exit code 5.

Сравнение не меняет consumer inbox и не переносит ACK cursor. Перед согласованным переключением Reader service reference в RB-11 сохраните sealed target, создайте отдельную рабочую копию, provision нужные runtime credentials/HBA/TLS, восстановите subscription bindings и проверьте redelivery на прежнем consumer inbox. Live activation не является побочным эффектом compare/rebuild.

## 6. Проверить диапазон archive без изменения работающего Reader

```bash
pnpm ops -- archive verify-range --from-block '<first>' --to-block '<last-finalized>' \
  --archive '<raw archive directory>' --checkpoint-set '<checkpoints.json>' --output '<range.json>'
```

Та же независимая pipeline работает во временном reader-only cluster, проверяя максимум 10000 blocks. После безопасной остановки временный cluster удаляется; JSON report сохраняется. Raw archive — формат полного backup restore: `<versionedHash без 0x>.blob` и одноимённый `.json` с versioned hash, SHA-256, commitment и proof. Его весь inventory закрепляется до/после; каждый использованный blob повторно проходит KZG и binding. Эта команда не пишет в S3, source Reader или producer БД.

Если диапазон начинается после lane genesis, отсутствующий predecessor не заменяется anchor по догадке. Для полного checkpoint prefix нужен full rebuild от deployment либо ранее сохранённые доказанные события. INCOMPLETE report перечисляет unresolved retrieval и blocked lane; ранняя зависимостная/криптографическая ошибка возвращает FAILED.

## 7. Проверить полный восстановленный backup

```bash
pnpm ops -- backup verify --bundle '<full bundle path>' --sha256 '<manifest SHA256>' --key-file '<recovery key>'
pnpm ops -- backup restore --bundle '<full bundle path>' --sha256 '<manifest SHA256>' --key-file '<recovery key>' \
  --target '<новый точный каталог>' --dry-run --reason '<incidentId>'
pnpm ops -- backup restore --bundle '<full bundle path>' --sha256 '<manifest SHA256>' --key-file '<recovery key>' \
  --target '<тот же каталог>' --apply --expected-revision '<manifest SHA256>' --reason '<incidentId>'
pnpm ops -- recovery verify --target '<тот же каталог>' --checkpoint-set '<checkpoints.json>' --json
```

Последний шаг проверяет сохранённый native Reader evidence stream и подписи заданных checkpoints, заново сверяет их canonical finalized blocks и Registry logs с квалифицированными EL/CL. Все SQLite inbox envelopes проверяются повторно, текущий GPU consumer handler воспроизводится в отдельной БД, затем сравниваются jobs и contiguous cursors. Producer history также воспроизводится отдельным штатным `ProducerStore`: digest/payload/sequence/previousEventId, lane heads, business state, имеющиеся подписи и producer checkpoint bounds проверяются; unsigned intent остаётся явно unsigned. Ни один signer или бизнес-эффект исходной установки не вызывается.

Reader ACK должен иметь соответствующий inbox row и тот же localCommitId. Reader-ahead или разрыв ACK receipts блокируют результат. Consumer-ahead разрешается только как перечисленный диапазон безопасной повторной доставки уже committed events; данные target не меняются. Unsettled внешние эффекты и неподтверждённые producer direct nonce families требуют отдельного reconciliation. Проверка не выдаёт их за восстановленную публикацию.

`migrationRequirements` в full/операторской receipt отдельно показывает необходимость новых publisher/reader/control миграций. Исторический snapshot сначала проверяется по исходному append-only ledger и logical digest, без изменения схемы. Миграции выполняются позднее в отдельной рабочей копии, до запуска актуальных сервисов. Original sealed target и evidence сохраняются.
