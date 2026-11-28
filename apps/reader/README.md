# Независимый reader BB-1

Reader хранит собственный scan cursor, блоки, Registry logs, jobs извлечения, проверенные bytes и физические occurrences. Логическая идентичность события сохраняется при повторной публикации. Ключ плательщика, API key producer и подключение к publisher DB сервису не требуются.

Из корня выполните `pnpm install --frozen-lockfile` и `pnpm build`. Для запуска подготовьте файлы `BB_APP_MANIFEST_FILE`, `BB_SCHEMA_DIR` и `BB_DEPLOYMENT_MANIFEST_FILE` с доверенными `BB_APP_MANIFEST_SHA256` и `BB_DEPLOYMENT_MANIFEST_SHA256`. `BB_EL_URL_FILE` и `BB_CL_URL_FILE` указывают на закрытые файлы endpoint. В `BB_RPC_SOURCE_ID` задайте публичную метку источника.

1. Примените [bootstrap PostgreSQL](../../infra/postgres/bootstrap.sql) в выделенной БД. Для первоначальной миграции укажите `BB_MIGRATION_DB_URL_FILE` и выполните `node apps/reader/dist/cli.js provision`.
2. Передайте выданный contextId как `BB_READER_CONTEXT_ID`. В `BB_READER_DB_URL_FILE` укажите файл URL подключения с runtime-группой `bb_reader`.
3. Выполните `node apps/reader/dist/cli.js tick` либо запустите непрерывный `worker`. Один tick индексирует до 32 блоков, уменьшает диапазон при отказе провайдера и обрабатывает одну задачу извлечения. Курсор и новые jobs фиксируются одной транзакцией.
4. При смене нефинальной ветви reader сохраняет старые блоки и occurrences, возвращается к общему предку и сканирует новую ветвь. Расхождение с сохранённым finalized anchor останавливает scanner.

При прямом вызове Registry reader сверяет log с receipt, повторно читает транзакцию, проверяет calldata либо извлекает полный sidecar из Lighthouse. Для blob он рассчитывает индекс внутри блока, сверяет versioned hash, commitment, proof, frame и ABI. Затем проверяет подпись, полномочия и схему каждой записи. Состояния availability, structure и верификации записи хранятся отдельно. Вызовы checkpoint проходят отдельную проверку подписанного утверждения.

`pnpm --filter @blobbus/reader test:integration` проверяет реальные транзакции PostgreSQL на управляемой последовательности RPC-ответов. Для прогона через EL/CL после сквозной квалификации publisher выполните `bash packages/db/test/postgres.sh ../../apps/reader/test/qualify.mjs` в той же оболочке до остановки enclave. Будет создан отдельный чистый кластер PostgreSQL. Результат сохраняется в `BB_DEVNET_DIR/reader-recovery.json`.

При изменении canonicality, финальности, verification или состава occurrences reader помечает затронутую lane для пересчёта. Очередной tick вычисляет observed и finalized prefix отдельно по доступным событиям с совпадающими sequence и previousEventId. В тесте с порядком поступления 3, 1, 2 finalized cursor остался на 1 до появления канонической финальной версии позиции 2, затем достиг 3. Второе появление того же eventId сохраняет отдельную occurrence.

В независимом прогоне пустой reader восстановил событие из блока 14, включая полный blob, и вычислил finalized prefix 1. Метка источника, hash блока, digest, слот, commitment и KZG proof записаны в [результате восстановления](../../infra/evidence/reader-recovery-electra.json).

## Доставка подписчику

Для первоначальной настройки подписки укажите путь к её JSON в `BB_SUBSCRIPTION_FILE`. Укажите `name`, `appId`, `start: {"mode":"earliest"}` и при необходимости массивы `streamIds`, `producerEpochs`, `producers`. Запустите `node apps/reader/dist/cli.js provision-subscription` с миграционным подключением и сохраните полученный UUID.

В control DB примените `pnpm --filter @blobbus/db migrate control`. Выдайте действующему API key две строки в `control.delivery_grants` для одного appId и UUID подписки с действиями `deliveries:consume` и `payload:read`. Начальный набор разрешений пуст. В `BB_DELIVERY_AUTH_DB_URL_FILE` укажите файл подключения с группой `bb_intake_auth`, в `BB_READER_DB_URL_FILE` — файл runtime-подключения reader. Для локального запуска задайте `BB_BIND_HOST=127.0.0.1` и `BB_PORT`, затем выполните `node apps/reader/dist/cli.js serve`. Сканирование ведёт отдельный процесс `worker`.

Клиент отправляет JSON и Bearer credential на `POST /v1/subscriptions/{id}/deliveries/poll`. Передайте UUID consumer, необязательные `limit` и `waitMs`. Полученный lease действует 30 секунд. После локального commit вызовите `POST /v1/subscriptions/{id}/deliveries/{deliveryId}/ack` с полями `leaseToken` и `localCommitId`. Для отказа используйте соседний маршрут `nack` с полями `leaseToken` и `reasonCode`. Десятая неудача сохраняет доставку в DLQ. До ACK следующая позиция этой lane остаётся закрыта.

Поведение проверяется командой `pnpm --filter @blobbus/reader test:integration`. Прогон использует временный PostgreSQL, конкурентные вызовы выдачи аренды, HTTP через loopback и контролируемые события. Тесты проверяют старую lease, повтор ACK, отзыв ключа, область подписки, повтор после DLQ и потерю доступности предшественника. Хранилище поддерживает повторную доставку из DLQ. Операторский HTTP API replay и применение события в локальной SQLite остаются открытыми частями BB-037 и BB-038.

## Producer-signed checkpoints

Для `CheckpointPublished` reader фильтрует appId по второму indexed argument и читает `publishCheckpoint` из транзакции. Он сверяет вызов с Registry log, повторно вычисляет EIP-712 digest и проверяет подпись и разрешение producer для полной lane. Каждый вызов хранится как отдельная occurrence. Миграция 009 ставит в очередь повторное чтение checkpoint logs от deployment block до прежней верхней границы. При обработке диапазона worker использует сохранённые финальные блоки. Основной scan cursor и ACK consumer сохраняются.

Текущая оценка доступна в `reader.checkpoint_status`, а изменения сохраняются в `reader.checkpoint_evaluations`. Подтверждение `SATISFIED` относится к указанным sequence и eventId. Пустой подписанный checkpoint может подтвердить пустой prefix. Для положительной sequence требуется проверенная непрерывная финальная цепочка до того же eventId. Несовместимые подлинные утверждения сохраняют `CONFLICT`, включая ранее наблюдавшуюся подпись из orphaned блока. [Проверки накопления доказательств](test/checkpoints.test.mjs)

## Страницы свидетельств события

После миграции reader 013 доступны `GET /v1/events/{eventId}/signatures` и `GET /v1/events/{eventId}/occurrences`. Первый запрос принимает `appId` установки и `limit` от 1 до 500, по умолчанию 100. Reader проверяет `events:read` для app, producer, epoch и serviceClass при каждом запросе. Ответ содержит `items`, `snapshot.id`, `snapshot.createdAt`, `snapshot.expiresAt`, `totalMatched`, `hasMore` и, если есть продолжение, `nextCursor`. Передайте его в `cursor` того же endpoint. Допускается повтор исходных параметров. [Контракт API, §8.6](../../docs/08_API.md)

| Коллекция | Параметры отбора | Порядок строк |
|---|---|---|
| `signatures` | `signatureHash`, `cryptoResult` | `checkedAt,id` |
| `occurrences` | `txHash`, `transport`, `blockFrom`, `blockTo`, `chainState`, `availability` | `blockNumber,logIndex,recordIndex,publicationId` |

Границы блоков включительные. Все поля ответа фиксируются в одной транзакции PostgreSQL уровня REPEATABLE READ. Позднее включение или смена статуса видны в новом снимке. Для каждого ключа reader отводит до четырёх активных снимков на 300 секунд. Одностраничная выборка сразу освобождает место. В таблицах снимков хранятся метаданные. Содержимое записи читается отдельным запросом с соответствующими правами. Восстановление базы reader переносит ключ MAC вместе со схемой. Срок действия курсора отсчитывается от исходной даты создания.

| Ответ | Действие клиента |
|---|---|
| 400 INVALID_CURSOR / UNSUPPORTED_FILTER | Проверить параметры и использовать курсор, выданный reader |
| 409 CURSOR_CONTEXT_MISMATCH | Открыть новый снимок для изменившегося контекста |
| 410 CURSOR_EXPIRED | Повторить первый запрос |
| 422 FILTER_TOO_BROAD | Сузить выборку до 100 000 строк |
| 429 SNAPSHOT_LIMIT | Дождаться освобождения места |
| 503 SNAPSHOT_BUILD_BUSY | Повторить запрос с задержкой. Reader ограничивает построение тремя секундами |

[Граничные и браузерные проверки](../../infra/evidence/event-content/README.md)

## Поиск событий

После миграции reader 014 маршрут `GET /v1/events` принимает `appId` установки и возвращает страницу метаданных. Строка соответствует одному eventId. В ней сохранены lane, stream, producer, sequence, схема, размер payload, исходная отметка времени производителя, время первого наблюдения, результат проверки и причины ожидания доставки. Для включений возвращаются их число и отдельные наборы наблюдавшихся состояний. Подробности каждого включения доступны в карточке события.

| Отбор | Параметры |
|---|---|
| Идентичность | `eventId`, `laneId`, `streamId`, `producer`, `producerEpoch`, `serviceClass`, `schemaId` |
| Позиция и проверка | `sequenceFrom`, `sequenceTo`, `verification` |
| Включение | `txHash`, `transport`, `chainState`, `availability`, `blockFrom`, `blockTo` |
| Время UTC | `timeFrom`, `timeTo` и `timeField` со значением `firstSeenAt` по умолчанию, `createdAt`, `includedAt` или `finalizedAt` |

Границы включительные. Позиции и номера блоков передаются десятичными строками. Для сочетания фильтров включения все условия должны выполняться у одной записи. Время включения берётся из timestamp блока, подтверждение финальности — из зафиксированного наблюдения reader, а время создания — из поля производителя. Publisher хранит время приёма, версию политики и историю отправок. Для поиска reader эти параметры недоступны.

Reader проверяет текущие разрешения ключа на сочетание производителя, эпохи и класса. Подходящие записи образуют снимок в порядке `firstSeenAt,ingestId`. Изменение разрешений после выдачи курсора требует открыть новый снимок. В снимке хранятся eventId, изменяемые результаты проверки и состояния включений. Неизменяемые поля и размер payload reader читает по ключам запрошенной страницы. База reader хранит контрольную сумму набора разрешений. Сами разрешения читает отдельный pool авторизации control. Сроки, квоты и формат продолжения совпадают с коллекциями подписей и включений. [Проверка каталога](../../infra/evidence/event-content/README.md#каталог-событий)

## Состояние lane

`GET /v1/lanes/{laneId}` возвращает переносимый ключ lane, наблюдаемый и финализированный непрерывные префиксы, первый пропуск и ссылки на свидетельства конфликтов подписанных событий. Reader читает данные в одной транзакции `REPEATABLE READ`. Пока у lane есть запись в очереди пересчёта, поле `projection.state` равно `PENDING`. Остановка reader обозначается отдельно. Граница доказанной полноты указывается только для доступной `SATISFIED` контрольной точки с наибольшей подписанной позицией.

Чтение требует активного ключа с `events:read` для приложения, производителя и эпохи. Ссылки на события в префиксе и версии в конфликте зависят от разрешённых классов обслуживания. Reader возвращает до 20 доступных конфликтов и до 20 курсоров, для которых у ключа есть `deliveries:read` на конкретную подписку. В обоих списках отмечается усечение. Курсор содержит последнюю подтверждённую reader позицию ACK и ревизию. [Проверка с реорганизацией](../../infra/evidence/event-content/README.md#пропуски-и-конфликты-lane)

## Каталог lane

`GET /v1/lanes?appId=…` возвращает снимок доступных lane в порядке возрастания переносимого `laneId`. Поддерживаются точные фильтры `laneId`, `streamId`, `producer`, `producerEpoch` и `state`. Значения `PENDING` и `CURRENT` относятся к пересчёту непрерывных позиций. `GAP` выбирает рассчитанные lane с первым известным пропуском. `CONFLICT` выбирает lane, у которых reader сохранил свидетельство конфликта событий. Конфликт может быть виден, пока reader ещё пересчитывает позиции. `readerHalted` возвращается отдельно.

В ответ входят полный ключ, наблюдаемая и финализированная позиции, первый пропуск и первая спорная позиция при наличии. Снимок хранит laneId и изменяемые поля. Полный ключ читается по идентификаторам текущей страницы. Несколько разрешённых классов одного производителя и эпохи дают одну строку на lane. Каталог использует общую квоту и срок действия снимков reader. Изменение набора прав чтения требует нового снимка. Миграция 015 сохраняет действующие снимки событий, подписей и включений. [Проверки и команды воспроизведения](../../infra/evidence/event-content/README.md#каталог-lane)
