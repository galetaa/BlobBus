# Приём и проверка событий

Fastify принимает один подписанный event в контексте одного application manifest. Квитанция связывает eventId с местом в durable queue PostgreSQL. Подлинные конфликтующие подписи сохраняются, включая случай, когда payload одной из версий не проходит проверку схемы. Подробности контракта приведены в [главе 08](../../docs/08_API.md).

## Запуск

Из корня проекта выполните `pnpm install --frozen-lockfile` и `pnpm build`. Для отдельной БД администратор однократно применяет [bootstrap.sql](../../infra/postgres/bootstrap.sql) и создаёт отдельные login с членством в соответствующей группе. Подготовьте закрытые файлы с URL соединения для migrator, publisher и intake-auth. Каждый runtime login получает только одну одноимённую группу. Путь к файлу migration URL нужен на этапе provision.

В примере используется локальный fixture. Для deployment укажите приложение, schemas, доверенный SHA-256, стартовый блок развернутого Registry и policy своего deployment.

```sh
export BB_APP_MANIFEST_FILE=fixtures/gpu-v1/application.json
export BB_APP_MANIFEST_SHA256="$(cat fixtures/gpu-v1/application.sha256)"
export BB_SCHEMA_DIR=packages/config/schemas
export BB_ADMISSION_POLICY_FILE=fixtures/gpu-v1/admission-policy.json
export BB_DEPLOYMENT_START_BLOCK=0
export BB_MIGRATION_DB_URL_FILE=/run/secrets/migration-db-url
node packages/db/dist/cli.js control
node apps/publisher/dist/cli.js provision
```

Перенесите выданный `contextId` в переменную `BB_CONTEXT_ID` процесса publisher. Для первого запроса требуется активный API key и предметный grant в control DB. Тестовый runner создаёт отдельного владельца, ключ и grants в приватной БД. Пользовательский выпуск ключей через панель управления остаётся в backlog.

```sh
export BB_PUBLISHER_DB_URL_FILE=/run/secrets/publisher-db-url
export BB_INTAKE_AUTH_DB_URL_FILE=/run/secrets/intake-auth-db-url
export BB_REQUESTS_PER_SECOND=100
export BB_BIND_HOST=127.0.0.1
export BB_PORT=3001
node apps/publisher/dist/cli.js serve
```

`GET /health/ready` проверяет миграции publisher, доступ к auth view и digest политики. Для локального SDK разрешён HTTP loopback, для внешнего адреса нужен HTTPS. При успешном POST поле `statusUrl` указывает на metadata. Полные bytes доступны через отдельный GET с обоими scopes. При отзыве ключа следующий запрос требует действующий credential.

## Интеграционная проверка

`pnpm test:integration` запускается обычным пользователем с установленными PostgreSQL server tools, `pg_config` и `psql`. Runner создаёт и удаляет собственный кластер в приватном временном каталоге. Каждая группа тестов подключается по Unix socket и проверяет права реальными логинами. HTTP-тест открывает порт loopback. Запуск не требует работающего пользовательского кластера, ключа Ethereum или обращения к hosted DB.

## Отправка в Registry

После миграций и `provision` владелец настраивает выделенный EOA командой `node apps/publisher/dist/cli.js provision-sender`. Она принимает идентификатор контекста `BB_CONTEXT_ID`, lowercase адрес `BB_PAYER_ADDRESS`, сверенный с журналом начальный `BB_INITIAL_NONCE` и лимит `BB_TOTAL_BUDGET_WEI` в decimal strings. Повтор сверяет исходную конфигурацию. Возвращённый `accountId` передайте как `BB_SIGNER_ACCOUNT_ID`.

Для `dispatch-tick` и непрерывного `dispatch-worker` требуются те же application manifest, schemas, admission policy и publisher DB URL, что и для intake, а также следующие параметры.

| Параметр | Назначение |
| --- | --- |
| `BB_DEPLOYMENT_MANIFEST_FILE`, `BB_DEPLOYMENT_MANIFEST_SHA256` | Фактический deployment и доверенный digest. Worker сверяет genesis, Registry bytecode, блок deployment и цепочку из CL. |
| `BB_EL_URL_FILE`, `BB_CL_URL_FILE`, `BB_RPC_SOURCE_ID` | Файлы endpoint и публичная метка источника для наблюдений. Для локальной квалификации используется HTTP loopback. |
| `BB_PAYER_KEY_FILE` | Закрытый файл ключа выделенного плательщика. |
| `BB_DISPATCH_FEES_FILE` | JSON с decimal strings для maxFeePerGas, maxPriorityFeePerGas, maxFeePerBlobGas, maxGasLimit и gasMarginBps. Значение 12000 означает 120% результата estimateGas. |

Один tick резервирует batch, подписывает ранее сохранённый intent, отправляет сохранённые bytes или проверяет receipt. После потери RPC-ответа повторный запуск читает журнал PostgreSQL. Для ручной замены комиссии используйте `replace-fees` с `BB_FAMILY_ID`, новыми caps в файле fees и общим верхним лимитом этой транзакции `BB_REPLACEMENT_MAX_WEI`. Worker проверяет наличие pending transaction. Старшая generation сохраняет gasLimit, nonce, адрес, calldata, blob и набор событий.

Для воспроизведения BB-025/026 разверните свежую локальную сеть по [инструкции Registry](../../contracts/README.md). После проверки deployment оставьте enclave работающим и выполните `bash apps/publisher/test/qualify-dispatch.sh`. Runner использует собственный PostgreSQL, локальный producer и обычные SDK, Fastify и dispatch CLI. Proxy передаёт signed transaction Geth и рвёт соединение до передачи первого успешного ответа. Каждый следующий tick стартует в новом процессе. Журнал находится рядом с приватным deployment в `BB_DEVNET_DIR`. Там же сохраняется `publisher-dispatch.json` с подтверждённым исходом и денежными проводками.

Проверенный сквозной результат содержит один nonce, один потерянный RPC-ответ, finalized receipt и одно списание фактического расхода. Резерв 289842000000000 wei удерживался до финальности, затем ledger зафиксировал расход 30176136016358 wei. Строки RESERVE, RELEASE и ACTUAL доступны в [журнале прогона](../../infra/evidence/publisher-dispatch-electra.json).

В `BB_DISPATCH_FEES_FILE` оператор может задать `requiredTransport` со значением `CALLDATA` или `BLOB`. Worker проверяет пригодность и лимиты указанного транспорта. При отсутствии поля действует выбор по стоимости. Оба варианта доставки одних и тех же сохранённых подписей проверяет сценарий A3. [Два независимых publisher](../demo-consumer/README.md)

Publisher и reader принимают `Authorization: Bearer bbk_<UUID>.<secret>`, где secret — 32 байта в base64url без padding. В control PostgreSQL хранится SHA-256 исходных байтов. При обновлении сначала остановите workers, обновите publisher и reader, затем запустите SDK-клиенты той же версии. SDK преобразует сохранённый старым клиентом файл `UUID.hex` при чтении в памяти. Значение verifier и права остаются привязаны к существующему ключу. [Контракт API](../../docs/08_API.md)

## Политика выбора пакета

В файл политики новой установки можно добавить `"scheduler":{"algorithm":"EDF_DRR","weights":{}}`. Вес по умолчанию равен 1. Ключ веса — адрес producer в нижнем регистре, значение — целое 1..100. Конфигурация участвует в digest установки. Для ранее созданной политики без этого поля worker сохраняет FIFO с защитным интервалом по deadline.

Вариант EDF_DRR резервирует 20% полезной ёмкости для normal, обслуживает due prefix по EDF и затем добавляет оставшиеся normal из очередей producer. Worker записывает заработанный quantum, списание за DRR и позицию обхода в транзакции резервирования пакета. При ограничении обхода и пустом выборе он может отдельно зафиксировать продвижение раунда. Cancel до подписи и finalized revert возвращают списанные байты. Оценка стоимости и проверка лимитов отправки по-прежнему выполняются для сформированного пакета. Ожидание по прогнозу цены проверяется отдельно в BB-047.

Для повтора используйте `pnpm --filter @blobbus/scheduler test:unit` и `pnpm --filter @blobbus/publisher test:integration`. Первый набор проверяет детерминизм, резерв, веса, динамическую смену head и разбиение на потоки. Второй проходит путь PostgreSQL от выбора до отмены, повторной отправки и окончательного списания.

Значение `"algorithm":"blobbus_v1"` дополнительно включает прогноз ожидания. Worker получает уведомления PostgreSQL о новых commit очереди, собирает полные секундные интервалы монотонных часов и обновляет цены при наблюдении нового canonical head. После запуска, переподключения слушателя или обнаруженного reorg прогнозу снова нужны пять полных интервалов и три наблюдения цены. WAIT сохраняет снимок решения, причину, ближайший момент пробуждения и позицию обхода. Запись происходит после повторной проверки ближайшего deadline и версии состояния. Повторный выбор начинается с прежних DRR credits. Локальные тесты проверяют точное равенство у порога экономии 5% и более раннее пробуждение по commit очереди.

Перед выбором работы sender сверяет добытый nonce аккаунта с первой позицией за пределами локальных резервирований, в том числе при пустой очереди. Если сеть продвинулась дальше, sender записывает `UNEXPECTED_NONCE_CONSUMED`. Доступные квитанции известных families по-прежнему можно сверять. Команды `investigate-nonce` и `record-nonce-evidence` помогают восстановить историю без подключения ключа плательщика. [Расследование после восстановления](../../infra/recovery/README.md#если-после-отсечки-занят-следующий-nonce)

## Уведомления

После миграции publisher 013 сервис принимает `GET /v1/notifications?appId=…` с `Accept: text/event-stream` и bearer-ключом с правом `events:read`. Изменение очереди, конфликт позиции или остановка отправителя создают уведомление после commit. Для ссылок на checkpoint и операцию relay дополнительно требуется разрешение на соответствующий поток checkpoint. При ответе 409 `SSE_RESYNC_REQUIRED` клиент перечитывает состояние через API и открывает новый поток. [Контракт SSE](../../docs/08_API.md#89-sse-как-канал-уведомлений)

## Версии политики

Миграция publisher 014 добавляет неизменяемые документы, журнал активаций и историю ревизий черновика. На обновлённой установке повторите обычный `provision` с исходным `BB_ADMISSION_POLICY_FILE`. Процесс сверит digest с сохранённым значением. До восстановления исходного документа intake продолжает принимать события с совпадающей конфигурацией. При повторном запуске provisioning после активации сохраняет выбранную версию.

`/v1/control/policy-versions` обслуживает историю, создание, чтение, PATCH, validate и activate. Операция получает UUID и Location после durable commit. Статус доступен владельцу операции по `/v1/control/operations/{id}`. Повтор с тем же ключом возвращает прежнюю операцию. Проверка фиксирует документ, список изменённых полей, размер очереди и превышения предлагаемых квот. Параметр `simulationWindow` принимает `from` и `to` в RFC 3339 и ограничивает выборку по времени приёма полуинтервалом от from до to. Общая загрузка очереди сохраняется в отчёте отдельно.

Publisher и BFF используют отдельный `BB_POLICY_SERVICE_KEY_FILE` и проверяют локальную сессию. Для просмотра нужны доступ к приложению и `config:read`, для изменения также роль operator/owner и `scheduler:operate`. API-ключ с `config:read` может читать опубликованные версии. На локальном Electra-стенде launcher создаёт служебный ключ и передаёт его только двум сервисам. [Проверки и результаты](../../infra/evidence/policy-editor/README.md)

### Безопасная проверка отправки

Оператор с `scheduler:operate` получает действующую ревизию через `GET /v1/control/runtime?appId=…`. Команда `POST /v1/control/scheduler/flush` принимает JSON с `appId`, строкой `expectedRevision` и `reason`. Заголовок `Idempotency-Key` содержит UUID. После записи команды сервер возвращает 202 и ссылку `Location`. После потери ответа повтор того же запроса возвращает прежний идентификатор. Изменение очереди само по себе сохраняет ревизию управления.

Worker читает ожидающую команду при следующем цикле и проверяет действующий deployment, nonce, префикс lane, оценку газа и доступные средства. Адаптивный планировщик получает `flush=true` для одного решения. Результат `NO_ELIGIBLE_EVENTS` означает пустую выборку. При `BLOCKED` квитанция содержит причину. Если оценка исключила оба транспорта, в квитанции указана причина отдельно для calldata и blob. Результат `PREPARED` ссылается на резерв nonce. Резерв и квитанция фиксируются одной транзакцией PostgreSQL. Подписание, broadcast, включение и финальность видны в обычном журнале отправки.

Если worker остановлен, принятая команда остаётся `PENDING` до возобновления его работы. В одном приложении одновременно ожидает один запрос. Новый ключ со свежей ревизией в этот период возвращает 409 `FLUSH_PENDING`.

### Денежные параметры политики

`provision-sender` с `BB_DISPATCH_FEES_FILE` закрепляет исходные комиссии и бюджет основного плательщика для приложения. Локальный launcher передаёт также `BB_DISPATCH_FEES_SHA256`. Для существующей установки сначала примените миграцию publisher 016 и повторите provisioning с её исходными значениями. До привязки сервер принимает обычные события и показывает, что управление денежными лимитами ещё не настроено.

`GET /v1/control/sender-budget?appId=…` требует `config:read` и возвращает счёт плательщика, исходные и действующие лимиты, ревизию денежного журнала, сумму резервов, финализированные списания и доступный остаток. Область учёта задают chainId, Registry, приложение и счёт. Через обычную команду изменения черновика оператор передаёт полный объект `changes.money` с десятичными строками `totalBudgetWei`, `maxFeePerGas`, `maxPriorityFeePerGas`, `maxFeePerBlobGas` и `maxGasLimit`. Максимальный priority fee ограничен потолком execution fee.

При активации PostgreSQL обновляет версию и потолок бюджета в одной транзакции. Если сумма обязательств превышает новый потолок, доступный остаток равен нулю. Подготовленные резервы сохраняют исходные условия до штатного исполнения или освобождения. Worker использует новую политику при следующем выборе транспорта. Попытка увеличить комиссии по уже отправленной транзакции проходит проверку действующих ограничений. Повторный запуск с исходным профилем проверяет привязку и сохраняет действующие лимиты.
