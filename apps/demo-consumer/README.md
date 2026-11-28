# SQLite consumer для GPU-событий

Consumer читает подписанные события через HTTP reader. Локальный manifest задаёт допустимые domain, producer, epoch, stream, service class и схемы. SDK заново проверяет подпись, eventId, laneId, payloadHash и версию manifest. Сведения о каноничности и финальности приходят от выбранного reader.

## Запуск

Из корня установите зависимости `pnpm install --frozen-lockfile` и соберите `pnpm build`. Подготовьте подписку и scoped API key по [инструкции reader](../reader/README.md).

| Переменная | Значение |
|---|---|
| `BB_CONSUMER_SQLITE` | Путь к локальной бизнес-БД в закрытом каталоге |
| `BB_APP_MANIFEST_FILE`, `BB_APP_MANIFEST_SHA256`, `BB_SCHEMA_DIR` | Файл доверенного manifest, его закреплённый SHA-256 и каталог точных JSON Schema |
| `BB_SUBSCRIPTION_ID`, `BB_CONSUMER_ID` | UUID подписки и экземпляра consumer |
| `BB_CONSUMER_CAPACITY` | Максимум одновременно получаемых lane, 1–500. Для сценария A2 используется 6 |
| `BB_READER_ORIGIN_FILE` | Файл с HTTPS origin reader. Для локального стенда поддерживается HTTP на loopback |
| `BB_CONSUMER_API_KEY_FILE` | Закрытый файл с credential для данной подписки |

Выполните `node apps/demo-consumer/dist/cli.js migrate` с путём к SQLite. Затем `node apps/demo-consumer/dist/cli.js tick` обработает один poll, а `worker` продолжит опрос до SIGTERM или SIGINT. Серверное подключение к SQL и ключ подписи consumer не требуются.

## Граница транзакции

Вызов SDK `consumeOnce(store, reader, consumerId, capacity, waitMs, signal)` сначала повторяет ожидающие ACK, затем получает delivery. SQLite-адаптер сохраняет inbox, переход состояния job, курсор lane и намерение ACK в одном `BEGIN IMMEDIATE`. Обработчик получает тот же SQLite handle. Формирование ACK начинается после COMMIT. Квитанция проверяется по deliveryId, eventId, laneId и sequence.

| Ситуация | Результат |
|---|---|
| Процесс завершился до COMMIT | SQLite откатывает все четыре изменения. Reader сможет выдать новую lease |
| Ответ на ACK потерян | Намерение и localCommitId остаются в SQLite. Повтор подтверждает ту же доставку |
| Reader вернул LEASE_STALE | Старое намерение закрывается. Свежая lease для известного eventId использует прежний localCommitId |
| Получен более высокий sequence | SQLite сохраняет подписанные bytes и BLOCKED_GAP. При получении предшественников повтор может пройти |
| Две подлинные версии одной позиции | SQLite сохраняет конфликт и блокирует затронутую lane. Другие lane продолжают работу |
| Ошибка бизнес-перехода | Транзакция откатывается. NACK оставляет retry/DLQ под управлением reader |
| Ошибка подписи, domain, schema или финальности | Consumer отклоняет delivery. При наличии корректного идентификатора lease отправляет NACK |

Восстановите SQLite согласованной резервной копией всей базы либо создайте новый consumer и подписку с началом `earliest`. При работающем процессе используйте SQLite backup API. Для холодной копии остановите consumer и выполните checkpoint WAL. В базе хранятся подписанный контент и действующие lease tokens, поэтому резервным копиям нужны те же права доступа.

## Проверки

`pnpm --filter @blobbus/demo-consumer test:unit` запускает проверки SQLite, прерывание дочернего процесса, повтор ACK и сценарий из 60 зафиксированных подписанных событий. Эталонный SHA-256 бизнес-проекции вычисляется по UTF-8 JSON массиву строк, отсортированных по job_id. Порядок полей задаёт `businessColumns` в генераторе. Каждая строка содержит идентификаторы job и executor, состояние, task digest, requested units, времена старта и завершения, result digest, consumed units и error code. [Фиксированные векторы](../../fixtures/gpu-acceptance/expected.json) · [Генератор сценария](../demo-producer/test/a2-fixture.mjs)

Для проверки цепочки от producer до consumer разверните Registry в свежем приватном Electra devnet по [инструкции к контракту](../../contracts/README.md), сохраните переменные `BB_DEVNET_DIR`, `M0_EL` и `M0_CL`, затем выполните из корня следующие команды.

```sh
BB_QUALIFY_SCENARIO=A2 bash apps/publisher/test/qualify-dispatch.sh
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
```

В каталоге devnet появляются `publisher-a2.json` и `consumer-a2.json`. Отчёты содержат eventId, hash и стоимость транзакций, record index, KZG commitment, deliveryId, localCommitId, локальный результат и удалённые курсоры. Для другой chain или Registry требуются новые подписи. Фиксированные скаляры генератора предназначены только для тестового стенда.

Результаты двух независимых восстановлений, команды сверки и условия прогона опубликованы в [отчёте A2](../../infra/evidence/a2-consumer.md).

Для A3 при создании нового devnet передайте `--second-publisher` команде `node infra/m0/prepare-devnet.mts`. Это создаст отдельного плательщика с тестовым балансом. После deployment запустите следующие команды. Второй скрипт сам создаёт reader и consumer, дожидается применения исходных 60 событий, затем запускает второй publisher с отдельной PostgreSQL и исходными подписями.

```sh
BB_QUALIFY_SCENARIO=A2 bash apps/publisher/test/qualify-dispatch.sh
bash apps/publisher/test/qualify-a3.sh
node apps/reader/test/compare-a3.mjs capture "$BB_DEVNET_DIR" "$BB_DEVNET_DIR/a3-report.json"
node apps/reader/test/compare-a3.mjs verify "$BB_DEVNET_DIR/a3-report.json"
```

Команда capture считывает receipt каждого плательщика из живого EL и сверяет расходы с журналом publisher. Последняя команда проверяет сохранённый отчёт автономно.

Сохранённый прогон от 28 ноября содержит фактические receipts обоих плательщиков, связи для всех 120 включений и результаты consumer. [Отчёт A3](../../infra/evidence/a3-calldata.md)
