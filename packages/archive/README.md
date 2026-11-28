# Хранение blob в S3

Для каждой подписанной blob-транзакции publisher в той же транзакции PostgreSQL ставит batch в `publisher.archive_jobs`. Reader после проверки полного тела регистрирует свою задачу в `reader.archive_jobs`. Обе очереди имеют собственные leases и повторы. При обновлении БД миграции добавляют уже подписанные batch и уже сохранённые reader тела. Архивные workers работают с immutable bytes своих сервисов.

## Настройка

Настройте S3-compatible endpoint и выделенный bucket. Для квалифицированного локального профиля используется MinIO с версионированием и Object Lock GOVERNANCE по умолчанию на 90 дней. Управление bucket, lifecycle, удаление версий и обход retention доступны только отдельному оператору. Для диапазонов под длительным hold сохраняйте независимую проверенную копию до снятия hold. Тест с новым локальным bucket проверяет срок на конкретной версии объекта. [Модель хранения](../../docs/07_DATA_MODEL.md) · [Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html)

Передайте серверу файл `BB_ARCHIVE_CONFIG_FILE` со следующими полями.

```json
{"endpoint":"http://127.0.0.1:9000","region":"us-east-1","bucket":"blobbus-archive","prefix":"history"}
```

За пределами loopback нужен HTTPS. В отдельном закрытом файле храните JSON с `accessKeyId`, `secretAccessKey` и, для временной сессии, `sessionToken`. Для чтения reader использует `BB_ARCHIVE_CREDENTIAL_FILE`. Для копирования каждый archive worker получает свой `BB_ARCHIVE_WRITER_KEY_FILE` с правами чтения и записи в назначенный prefix. В процессе worker нужны исходные manifest-файлы и их SHA-256, ID контекста и строка подключения к его PostgreSQL. Ключ Ethereum для этого процесса не требуется.

```sh
node apps/publisher/dist/cli.js archive-worker
node apps/reader/dist/cli.js archive-worker
```

Команды запускаются как отдельные сервисы. Однократный запуск каждой очереди — `archive-tick`. Статус `AVAILABLE` в archive job означает, что read-back объекта и завершающего manifest прошёл. После недоступности S3 задача переходит в `RETRY` с backoff. После падения процесса другой worker подбирает истёкший lease. Несколько fee generations одной nonce family ссылаются на тот же batch.

## Порядок записи и чтения

Внутри `prefix/v1/genesisHash/registry/appId` worker создаёт `staging/<sha256>`, читает bytes обратно, затем проверяет `objects/<sha256>` и последним публикует `manifests/<versionedHash>.json`. Условный PUT с `If-None-Match: *` защищает существующий ключ. Повтор всегда сверяет содержимое. Для reader единственной точкой входа является завершённый manifest с ожидаемым versioned hash. Reader проверяет контекст, точный размер 131072, SHA-256 и полное KZG-доказательство. Затем применяет обычные проверки frame, ABI, подписей и lane. [Условная запись S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)

При чтении reader сначала проверяет связь Registry log, receipt, блока и прямой транзакции. При наличии архивной конфигурации он может получить тело через S3, если исторический sidecar недоступен. Дополнительный источник задают `BB_ARCHIVE_SECONDARY_CONFIG_FILE` и `BB_ARCHIVE_SECONDARY_CREDENTIAL_FILE`. По умолчанию порядок — `network,archive/s3,archive/secondary` с пропуском ненастроенных архивов. Через `BB_BLOB_SOURCE_ORDER` можно указать свою перестановку настроенных источников. Результат каждой попытки хранится отдельно. Совпадение архивных bytes само по себе не повышает финальность блока.

## Локальная проверка

На Linux x64 соберите квалифицируемый MinIO из указанной ревизии Go-модуля либо укажите путь к ранее собранному бинарнику. Команды выполняются из корня проекта после frozen install и build. Проверка использует временный bucket на loopback, разные ограниченные STS credentials и случайный пароль администратора. Она завершает собственный процесс MinIO и удаляет его тестовый каталог.

```sh
bb_minio_bin_dir=$(mktemp -d)
GOBIN="$bb_minio_bin_dir" go install github.com/minio/minio@v0.0.0-20251015172955-9e49d5e7a648
export BB_MINIO_BIN="$bb_minio_bin_dir/minio"
pnpm test:archive
```

Для сетевой проверки сначала выполните обычный сценарий A2 на свежем Registry. Дождитесь, пока завершатся publisher и обычный reader, сохранив `publisher-a2.json` и `consumer-a2.json` в `BB_DEVNET_DIR`. Оставьте только саму тестовую сеть работающей. В этом же окружении запустите следующую команду. [Квалификация Registry](../../contracts/README.md) · [Прямой прогон A2](../../infra/evidence/a2-consumer.md)

```sh
node packages/archive/test/with-minio.mjs bash apps/publisher/test/qualify-archive.sh
```

Runner сначала проверяет отказ архивной записи и последующий повтор. Затем полностью выключает кластер PostgreSQL publisher. Независимый reader начинает с пустой БД. Тестовый прокси возвращает 410 на исторические sidecars, остальные данные читает из реальных Geth/Lighthouse. В отдельном одноразовом bucket runner подменяет копию тела, проверяет состояние CORRUPT и отсутствие записей из неё, затем восстанавливает исходные bytes и проверяет повтор. Результаты сохраняются в `consumer-archive.json`.

## Копия защищённого диапазона

`pnpm archive:export` читает финализированный диапазон из PostgreSQL reader и переносит каждый объявленный blob из основного S3 в резервный. Укажите штатные `BB_APP_MANIFEST_FILE`, `BB_APP_MANIFEST_SHA256`, `BB_SCHEMA_DIR`, закреплённые `BB_DEPLOYMENT_MANIFEST_FILE`, `BB_DEPLOYMENT_MANIFEST_SHA256`, а также `BB_READER_DB_URL_FILE` и `BB_READER_CONTEXT_ID`. Команда использует права чтения reader.

| Параметр | Назначение |
|---|---|
| `BB_ARCHIVE_FIRST_BLOCK`, `BB_ARCHIVE_LAST_BLOCK` | Включительные десятичные номера блоков от начала deployment до финализированного курсора reader |
| `BB_ARCHIVE_CONFIG_FILE`, `BB_ARCHIVE_CREDENTIAL_FILE` | Основной S3 и его read-only credential |
| `BB_ARCHIVE_SECONDARY_CONFIG_FILE`, `BB_ARCHIVE_BACKUP_WRITER_KEY_FILE` | Резервный S3 и отдельный credential с GetObject и PutObject |
| `BB_ARCHIVE_EXPORT_DIR` | Существующий закрытый каталог для описи |

Выберите резервное хранилище в отдельном домене отказа. Команда отклоняет совпадающие endpoint и bucket. Физическое размещение и доступность второй площадки подтверждает оператор. Reader сверяет хеш блока развертывания, непрерывное покрытие выбранных высот и верхнюю границу финальности. Архивный клиент проверяет SHA-256 и KZG при чтении, использует условные записи и повторно считывает blob из целевого хранилища.

Команда выводит путь и SHA-256 файла `inventory.jsonl`. Первая строка закрепляет domain, диапазон и последний block hash. На каждое вхождение blob приходится одна строка с block hash, tx hash, log index, versioned hash и SHA-256 исходных байтов. Если проверка любого вхождения завершилась ошибкой, опубликованная опись для этого запуска отсутствует. Уже скопированные объекты доступны для идемпотентного повтора. Для чтения копии через reader используйте отдельный `BB_ARCHIVE_SECONDARY_CREDENTIAL_FILE` с GetObject.

Интеграционная проверка `pnpm test:backup:archive` требует `BB_MINIO_BIN`. Она создаёт два отдельных MinIO с собственными данными и временными credentials, PostgreSQL с реальными миграциями и синтетические chain observations. Тест сравнивает исходный blob с чтением второго сервера и проверяет отказ при несовпадающем покрытии, отсутствующем объекте и непроверенном вхождении.
