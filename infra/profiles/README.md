# Проверка рабочего места и профиля

Из корня репозитория после `pnpm install --frozen-lockfile` выполните следующие команды.

```sh
pnpm run doctor -- --profile local-demo --json
pnpm config:validate -- --profile local-demo --json
```

`pnpm run doctor` проверяет закреплённые версии Node.js, pnpm, TypeScript, Foundry, solc, viem, c-kzg и архитектуру квалифицированной сборки. Он загружает тот же setup с проверкой SHA-256, что и publisher, строит и проверяет KZG proof, открывает временную SQLite в памяти, опрашивает Docker Engine и Compose. Отчёт содержит свободное место на файловой системе рабочей копии и результат пробного bind на loopback-порту панели. Запускайте команду до старта стенда. Если Foundry ещё не установил закреплённый solc, его можно получить при первой сборке через `pnpm --filter @blobbus/contracts build`.

В `ci.json` и `local-demo.json` явно выбран режим `fixture`. Значение `gatewayPort` по умолчанию равно 3000. `minimumFreeMiB` задаёт дополнительный локальный порог, значение 0 допускает любой положительный объём. Для своей установки передайте путь через `--config`. Относительные ссылки в JSON разрешаются от каталога этого файла. Для автоматизации также доступны `BB_ENV` и `BB_CONFIG_FILE`, явные флаги имеют приоритет.

`config:validate` проверяет прикладной manifest по его SHA-256, точные байты каждой схемы, admission policy publisher и пределы BB-1. В effective config входят параметры admission, идентификаторы домена и публичные хеши. SHA-256 считается по UTF-8 представлению `JSON.stringify(effective)` в порядке полей результата. Значения SQL credentials, ключи подписания и адреса RPC в отчёт не входят.

Для `local-full`, `testnet`, `prod-like` и `course-demo` нужен явный файл конфигурации установки. Укажите его профиль, пути к application manifest, схемам и admission policy. Для подключения живой сети замените объект `chain` следующим блоком, подставив настоящий SHA-256 deployment manifest.

```json
{
  "mode": "local-electra",
  "deployment": "deployment.json",
  "sha256": "<64 hex digits>",
  "executionUrlFile": "secrets/execution-url",
  "beaconUrlFile": "secrets/beacon-url"
}
```

`ci` принимает только `fixture`. `local-demo` допускает также `local-electra`. Для `local-full` нужен `local-electra`, для `testnet` нужен `testnet-electra`. `prod-like` и `course-demo` принимают оба режима Electra. Валидатор использует проверку reader/publisher для сопоставления chainId, genesis, deployment block, канонического EL-блока на голове CL и runtime code hash Registry. На CL требуется Electra без optimistic execution. Эти проверки читают сеть. Приёмка retrieval, бюджета signer, резервных копий и удалённой курсовой БД проводится отдельными сценариями.

Результат каждой команды содержит `state`, `operationId`, `requestId` и `retryable`. Код выхода 0 означает успешную проверку, 2 — ошибку параметров или конфигурации, 4 — недоступную зависимость, 5 — невыполненное условие запуска, 6 — ошибку верификации. Для получения чистого JSON из stdout используйте `pnpm --silent run doctor` и `pnpm --silent config:validate`.

[JSON Schema профиля](profile.schema.json) · [Пример local-demo](local-demo.json) · [Пример CI](ci.json)

## Хранилища Compose

```sh
pnpm infra:up -- --profile local-demo --json
pnpm db:migrate -- --profile local-demo --json
pnpm infra:down -- --profile local-demo --json
```

Команда запускает PostgreSQL 17.12 и MinIO во внутренней сети Compose, ждёт готовности обоих сервисов, создаёт раздельные SQL login и bucket `blobbus-archive`. Эта часть стенда обслуживает хранилища. Образы закреплены по OCI digest в [Compose](../compose/compose.yaml). Квалифицированный здесь бинарный файл MinIO сообщает commit `7ced9663e6a791fef9dc6be798ff24cda9c730ac`. На Linux порты хранилищ остаются внутри сети Docker. Для `local-demo` на macOS предусмотрен отдельный loopback transport, описанный ниже. Серверы работают от непривилегированных UID с read-only корневой файловой системой.

При первом запуске создаётся закрытый каталог профиля в `$XDG_STATE_HOME/blobbus` (по умолчанию `~/.local/state/blobbus`). Чтобы выбрать другое расположение, задайте `BB_INFRA_STATE_DIR` перед всеми тремя командами. Его абсолютный путь и профиль определяют имя Compose-проекта. На Linux сокет PostgreSQL размещается в подкаталоге `socket/`. Каждой SQL-роли соответствует собственный файл DSN в `credentials/`. Команда миграции автоматически выбирает `migrator.url` этой установки. Храните каталог вместе с резервными копиями соответствующих томов в защищённом хранилище.

Повторный `infra:up` использует прежние учётные данные. `infra:down` сохраняет именованные тома PostgreSQL и MinIO. Команда `pnpm test:infra` в отдельном временном проекте дважды выполняет запуск, записывает объект S3, останавливает хранилища, повторно проверяет SQL-версии и сравнивает содержимое объекта после запуска. Для этой проверки нужен локальный Docker Engine с Compose.

### macOS / Docker Desktop: локальный профиль

На macOS `local-demo` автоматически использует самостоятельный файл [compose.macos.yaml](../compose/compose.macos.yaml) **вместо** `compose.yaml`. Его нельзя объединять с Linux-файлом. PostgreSQL явно создаёт сокеты в `/tmp` и `/var/run/postgresql`, оба каталога — Linux tmpfs внутри контейнера. Стандартный каталог нужен также штатному entrypoint для свежей инициализации. Локальные приложения подключаются через `127.0.0.1:15432`. Порт не привязывается к LAN; MinIO остаётся во внутренней сети. Для Linux и остальных профилей исходный Compose transport не изменён. Этот режим предназначен для локальной разработки, а не для квалификации production, облачного контура или native PostgreSQL recovery.

Если предыдущая попытка завершилась `could not create any Unix-domain sockets`, не удаляйте тома и каталог credentials. После обновления ветки повторите `pnpm infra:up -- --profile local-demo --json`. Launcher сохранит имя проекта, пароли, роли и тома, атомарно заменит только штатные legacy socket DSN на loopback DSN. Нештатные или изменённые DSN будут отклонены. Существующая БД `blobbus` не пересоздаётся; если `initdb` успел создать только кластер, bootstrap создаст отсутствующую БД и применит обычную установку ролей. Затем выполните `pnpm db:migrate -- --profile local-demo --json` и `BB_ALLOW_LOCAL_HTTP=true pnpm dev -- --profile local-demo --json`. Для первого входа при необходимости выполните описанный ниже `owner:bootstrap`.

Требуется свободный локальный порт 15432. При конфликте освободите его или используйте Linux-стенд; не заменяйте loopback bind на `0.0.0.0`. При диагностике используйте только `-f infra/compose/compose.macos.yaml` с прежними project name, profile и credentials. Если ранее использовался объединённый Compose, остановленный контейнер PostgreSQL можно пересоздать `up -d --force-recreate --no-deps --wait postgres` с тем же project name; именованный `pgdata` сохраняется. После этого повторите штатный `infra:up` для bootstrap. `infra:up --json` сообщает `composeFile` и `transport` при ошибке запуска или bootstrap. На macOS `test:infra` проверяет эту отдельную конфигурацию и loopback port в новом временном проекте; для теста нужно сначала освободить 15432. Не передавайте содержимое секретов в логи. Нативная сборка Foundry на macOS и полноценный запуск Docker Desktop подлежат отдельной проверке на этом хосте.

## Миграции локальной установки

Для отдельно развёрнутой базы администратор выделенной PostgreSQL один раз применяет `infra/postgres/bootstrap.sql` и создаёт отдельный login с членством в `bb_migrator`. Передайте путь к защищённому файлу DSN в `BB_MIGRATION_DB_URL_FILE`. Проверьте выбранную БД и запустите `pnpm db:migrate -- --profile local-demo --json`. Для частного CA укажите `BB_MIGRATION_TLS_CA_FILE`. Команда поддерживает Unix socket, loopback и TCP с проверкой сертификата. Удалённый TCP всегда требует TLS. Для TCP в `testnet`, `prod-like` и `course-demo` TLS требуется и при использовании loopback.

Команда проверяет полномочия login и последовательно применяет схемы control, publisher, reader. Для каждой схемы в одной транзакции берётся advisory lock, сверяются уже применённые SQL-файлы и записываются новые версии, имена, SHA-256 и время в `schema_migrations`. Отчёт содержит исходную и итоговую версии и количество применённых файлов по каждой подтверждённой схеме. При сбое он указывает этап и завершённые схемы. После восстановления соединения повторите ту же команду для той же установки. Для несовпадающего digest сначала установите причину расхождения по архиву релиза. Код 3 означает отсутствие полномочий. У облачной БД отдельный владелец и команда `pnpm db:migrate:cloud`.

## Проверка профиля на приватной Electra

Для запущенной квалифицированной сети с развёрнутым BB-1 Registry задайте `BB_DEPLOYMENT_MANIFEST_FILE`, доверенный `BB_DEPLOYMENT_MANIFEST_SHA256`, `BB_EL_URL_FILE` и `BB_CL_URL_FILE`. Команда `pnpm --silent test:profile:devnet` строит временный синтетический application manifest для этого домена и запускает обычный `config:validate`. Затем она повторяет запрос с другим ожидаемым хешем runtime-кода и самостоятельно пересчитанным пином изменённого файла. Обе попытки читают одну и ту же сеть.

На приватной сети с chainId 4311928 команда подтвердила настоящий Registry с кодом выхода 0 и отвергла изменённый runtime hash с кодом 6. Сохранены genesis, транзакция развёртывания, block hash и хеши публичной конфигурации. [Протокол проверки Electra](../evidence/profile-electra.json)

В чистой копии коммита `a93eb61` прошли 14 команд, включая установку по lockfile, перезапуск хранилищ, Foundry, архив, миграции и браузерные сценарии. Проверка cloud в этом прогоне использовала отдельную локальную PostgreSQL с TLS и RLS. [Команды, коды выхода и проверенные версии](../evidence/ops-clean-checks.json)

## Локальная панель

Из корня выполните `pnpm infra:up -- --profile local-demo`, затем `pnpm db:migrate -- --profile local-demo`. На первом запуске подготовьте закрытый файл с паролем владельца длиной не менее 12 символов и JSON-файл профиля. Пароль читается точно, включая завершающий перевод строки. Задайте пути в `BB_OWNER_PASSWORD_FILE` и `BB_OWNER_PROFILE_FILE`. Пример профиля владельца для поставляемого fixture:

```json
{
  "login": "local.owner",
  "displayName": "Владелец установки",
  "appIds": ["0x27cafb6d927c959b12a4ab9637ba7c13b601e9a23287ec8ce11d500de9b8af63"],
  "scopes": ["jobs:read", "jobs:write", "jobs:publish"],
  "jobGrants": []
}
```

Однократно выполните `pnpm owner:bootstrap -- --profile local-demo --json`. Владелец сможет управлять черновиками. Для разрешения публикации задайте гранты конкретных потоков по главе 24. Секреты первого входа нужны только команде bootstrap.

Для разработки на своём компьютере выполните следующую команду:

```sh
BB_ALLOW_LOCAL_HTTP=true pnpm dev -- --profile local-demo --json
```

Откройте `origin` из сообщения `READY`. По умолчанию это `http://127.0.0.1:3000`. При наличии собственного HTTPS reverse proxy передайте `BB_PUBLIC_ORIGIN` с его точным HTTPS origin. HTTP требует явного согласия на loopback-режим. Gateway и приватный producer слушают loopback. Producer выбирает свободный порт при bind. Панель показывает режим fixture при входе и в рабочей области.

Черновики и outbox хранятся в `apps/producer.sqlite` каталога установки. Постоянные ключи сессий, курсоров и связывания команд лежат рядом с ним. Для демонстрационного producer лимит неподписанных записей равен 64. Ctrl+C останавливает оба приложения. Повторный запуск использует ту же БД и ключи. Публикация из интерфейса передаёт локальную команду в outbox. Отправку в Ethereum и получение квитанций выполняют отдельные workers.

Для подключения подготовленного reader передайте `BB_READER_ORIGIN` и `BB_READER_API_KEY_FILE`. Опциональный Workspace использует конфигурацию BFF через `CLOUD_ENABLED`, `CLOUD_INSTALLATION_ID`, файлы URL, CA и moderation workspace. Команды `owner:bootstrap` и `dev` принимают `--config` и используют `BB_INFRA_STATE_DIR` так же, как команды хранилища.

`pnpm test:dev` создаёт отдельную установку Compose, выполняет bootstrap, загружает Next.js UI и проходит вход и создание черновика через BFF. После остановки и запуска обоих процессов проверяются сохранённые сессия и содержимое черновика.

## Проверка готовности приложений

У gateway и приватного producer есть `GET /health/live` и `GET /health/ready`. Первая команда проверяет, отвечает ли процесс. Вторая проверяет зависимости, необходимые для работы с черновиками. Producer сверяет версии и хеши миграций открытой SQLite и вызывает функцию проверки сессии от имени своей роли PostgreSQL. Gateway сверяет схему control и опрашивает producer со своим служебным токеном и хешем application manifest. `pnpm dev` выводит `READY` после успешной проверки gateway и HTTP-проверки JS/CSS, на которые ссылается текущая HTML-страница `/method`. При недостающих файлах, неверном MIME или HTML вместо asset команда завершается с `DASHBOARD_ASSETS_UNAVAILABLE` (exit 4).

У HTTP API независимого reader readiness проверяет свою схему, контекст и manifest, состояние scan cursor, доступ к хранилищу API grants и канонический EL/CL deployment. При `HALT` callback проверки цепочки не вызывается. Доступность конкретного исторического blob видна в записи события. При недоступности зависимости readiness возвращает HTTP 503 с краткой причиной и `Retry-After`. Liveness продолжает отвечать без обращения к БД и RPC.

## Локальный запуск с Electra

При `chain.mode=local-electra` команда `pnpm dev` также запускает publisher intake, HTTP API независимого reader и его scanner. Профили `local-demo` и `local-full` принимают закреплённый deployment manifest и файлы URL EL и CL. В `local-full` для панели нужен HTTPS origin. После проверки пинов отдельный краткоживущий процесс выполняет идемпотентное provisioning контекстов. Рабочие процессы получают собственные SQL login. Reader использует EL и CL, свою БД и указанные источники архива.

Сообщение `READY` содержит loopback-адреса publisher и reader, идентификаторы контекстов и проверенный хеш конфигурации. Для доступа к событиям из панели укажите файл scoped reader credential в `BB_READER_API_KEY_FILE`. При таком запуске BFF получает фактический адрес reader от launcher. Владелец сессии отдельно должен иметь `events:read` и право на приложение. Ограничение запросов intake в этом профиле составляет 100 запросов в секунду на principal.

Для повтора на работающей приватной Electra задайте `BB_TEST_LOCAL_ELECTRA_PROFILE` с путём к JSON-профилю развёртывания и запустите `pnpm test:dev`. Проверка создаёт изолированные хранилища, запускает и перезапускает реальные процессы. Опциональный `BB_TEST_LOCAL_ELECTRA_RESULT` указывает на новый файл публичного протокола. В прогоне сеть имела chainId 4311928, после перезапуска reader дошёл до блока 8, запрос отсутствующего события через авторизованный BFF вернул 404. [Протокол запуска пяти процессов](../evidence/local-launch-electra.json)

### Подпись и приём событий из JobDraft

В частной Electra необязательная секция `producerDelivery` включает два отдельных процесса. `event-signer` сверяет публичный адрес с закреплённым manifest и подписывает сохранённый digest из SQLite. `outbox-dispatch` проверяет соединение с publisher и передаёт ему исходный подписанный envelope. Для записи в intake нужен credential с `events:publish` для соответствующих app, producer, epoch и serviceClass.

```json
{
  "producerDelivery": {
    "producer": "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    "signerKeyFile": "secrets/local-demo-producer.key",
    "intakeCredentialFile": "secrets/local-demo-intake.key"
  }
}
```

В примере указан публичный адрес синтетического GPU fixture. Пути отсчитываются от файла профиля. Храните ключ EOA и API credential в отдельных закрытых файлах за пределами Git. Пользователю панели нужны `jobs:publish` и подходящий `jobGrant`. После команды публикации карточка показывает состояние outbox. `ADMITTED` означает, что publisher подтвердил приём и записал событие в свою очередь. Транзакция Ethereum и её финализация имеют собственные состояния.

Для проверки на отдельном частном deployment M0 с chainId 4311928 и GPU fixture укажите его профиль в `BB_TEST_LOCAL_ELECTRA_PROFILE` и запустите `BB_TEST_LOCAL_PIPELINE=1 pnpm test:dev`. Тест создаёт собственную установку, ключи доступа, владельца и черновик, публикует через BFF и перезапускает сервисы. Путь для нового файла с результатом задаётся переменной `BB_TEST_LOCAL_ELECTRA_RESULT`. [Сохранённый результат](../evidence/local-outbox-electra.json) содержит eventId, состояние очереди, результат проверки подписи и номер блока scanner.

### Отправка batch в частную сеть

В профиле частной Electra M0 (chainId 4311928) секция `publisherSender` включает процесс `publisher-sender`. Он использует штатные nonce journal, lease и бюджет publisher. Конфигурация задаёт публичный адрес `payer`, путь `payerKeyFile`, исходный `initialNonce`, общий `totalBudgetWei`, путь `feesFile` и SHA-256 точных байтов этого файла в `feesSha256`. Nonce и бюджет передаются десятичными строками. Адрес плательщика должен отличаться от каждого producer в application manifest. Файл ключа доступен только процессу sender из числа запущенных сервисов.

При создании установки оператор указывает исходный nonce выделенного плательщика. При последующих запусках сохраняются исходный nonce и лимит бюджета. Provisioning сверяет их с постоянными записями. Перед началом работы sender проверяет ключ, хеш файла с комиссиями и соответствие Registry закреплённому deployment. Лимиты комиссии и газа определяются полями `maxFeePerGas`, `maxPriorityFeePerGas`, `maxFeePerBlobGas`, `maxGasLimit` и `gasMarginBps`. Все пять значений передаются десятичными строками.

Для проверки отправки из JobDraft на одноразовом стенде M0 используйте второй профинансированный аккаунт из `prepare-devnet.mts --second-publisher`. Вместе с `BB_TEST_LOCAL_PIPELINE=1` задайте `BB_TEST_LOCAL_BROADCAST=1`, `BB_TEST_LOCAL_PAYER_ADDRESS` и `BB_TEST_LOCAL_PAYER_KEY_FILE`. Тест предполагает исходный nonce 0 и общий лимит 0,01 тестового ETH. После приёма события тест перезапускает установку с sender и ждёт чтения канонического вхождения через BFF.

[Результат проверки sender](../evidence/local-sender-electra.json) содержит transactionHash, blockHash и независимо проверенное состояние вхождения на момент чтения.

### Локальное применение в consumer

При работающем независимом reader необязательная секция `consumer` запускает demo-consumer. Укажите UUID уже созданной подписки в `subscriptionId`, постоянный UUID экземпляра в `consumerId`, путь к его отдельному credential в `credentialFile` и число доступных мест в `capacity` от 1 до 500. Создание подписки описано в [инструкции reader](../../apps/reader/README.md). В control для ключа требуются `deliveries:consume` и `payload:read` на эту подписку и приложение. Перед `READY` consumer выполняет успешный цикл опроса reader.

Consumer хранит inbox, бизнес-таблицы, локальный непрерывный cursor и очередь ACK в отдельном файле `apps/consumer.sqlite` каталога установки. Перезапуск сохраняет файл, идентификатор подписки и результат уже зафиксированной обработки. При `BB_TEST_LOCAL_CONSUMER=1` проверка отправки M0 ждёт финализации, сопоставляет локальный commit с квитанцией reader и повторяет проверку после ещё одного перезапуска.

При `BB_TEST_LOCAL_UI=1` тест открывает карточку JobDraft в Chromium, выполняет публикацию кнопкой в интерфейсе и проверяет отображение квитанции. В этом режиме также нужен `BB_TEST_LOCAL_PIPELINE=1` и установленный Chromium для Playwright. Сохранённые `acceptedAt`, `deadlineAt`, версия политики и состояние очереди относятся к моменту приёма. Текущее вхождение в Ethereum открывается отдельной ссылкой в reader. При записи результата тест сохраняет снимок карточки рядом с JSON.

[Снимок квитанции](../../coursework/screenshots/admission/admission-receipt.png) и [данные прогона Chromium](../../coursework/screenshots/admission/run.json) связаны одним eventId. JSON также содержит SHA-256 снимка и наблюдение из очереди publisher.

Файлы `BB_READER_API_KEY_FILE` и `producerDelivery.intakeCredentialFile` можно подготовить через панель. Запустите установку с publisher и reader, войдите владельцем с нужными scopes и откройте «Ключи API». Для read credential выберите `events:read`, для intake — `events:publish`. Сохраните каждый секрет в отдельном закрытом файле, укажите соответствующие пути и перезапустите `pnpm dev`. Сервисный ключ consumer по-прежнему требует отдельных grants на конкретную подписку.

### Работа смены в панели

Главная страница и `/jobs` открывают очередь заданий. У диспетчера стартовая вкладка «Мои задания», у оператора публикации — «Вся очередь». Обе вкладки доступны обоим. Для передачи задания между сотрудниками используйте два профиля браузера или два устройства. Оба сотрудника работают с одним приложением через BFF.

1. Диспетчер с правами `jobs:read` и `jobs:write` создаёт черновик. Название, инициатор и назначенный вычислительный узел появляются в очереди оператора. Первая видимая страница без продолжения обновляется каждые 15 секунд. Кнопка «Обновить» запрашивает текущее состояние вручную.
2. Оператор с `jobs:read`, `jobs:publish` и грантом на нужный поток открывает черновик, проверяет параметры и подтверждает публикацию. Права `events:read` и `deliveries:read` открывают журнал проверки и квитанцию. «Доставлено» появляется после локального применения задания получателем и подтверждения ACK. Если сеть ещё подтверждает новое задание, журнал ранее доставленного задания уже доступен.
3. Откройте карточку события и перейдите к заметкам в рабочем пространстве. На двух устройствах войдите в учётную запись с доступом к этой заметке. Откройте редактирование одной версии, сохраните первое изменение и попробуйте сохранить второе. После конфликта нажмите «Сравнить с сохранённой версией».
4. В Benchmark Lab откройте «Подготовить прогон», запомните исходный лимит бюджета и проверьте значение 0. Верните исходный лимит, повторите проверку и запустите симуляцию. Для сравнения восьми политик на одной нагрузке откройте импортированную контрольную серию.

Для самостоятельного размещения рабочей PostgreSQL за Tailscale оба браузера используют один HTTPS origin панели. BFF подключается к БД с проверкой TLS и раздельными ролями. При частном центре сертификации передайте клиенту доверенным способом только его публичный сертификат. Учебный критерий удалённой облачной БД учитывается по действующей редакции главы 22 и согласованной топологии. [Результат прогона на частной Electra](../evidence/course-interactive/run.json) · [Очередь диспетчера](../evidence/course-interactive/desk-queue.png) · [Журнал передачи](../evidence/course-interactive/desk-handoff.png) · [Фактическая квитанция](../evidence/course-interactive/desk-delivery.json) · [Конфликт правок](../evidence/course-interactive/workspace-conflict.png)


### Восстановление загрузки панели (Next.js assets)

Если `/health/ready` отвечает 200, а браузер остаётся на «Загрузка…», проверьте Console/Network: ответ `text/html` на `/_next/static/*.js` или `.css` не является допустимым JavaScript/CSS. Не отключайте `nosniff`/CSP. Для production UI статические файлы выдаются отдельным маршрутом только из `apps/dashboard/web/.next/static`; отсутствующий файл возвращает 404 вместо HTML. Проверка пути отвергает traversal и symlinks за пределы каталога.

Перед сборкой остановите работающий launcher (`Ctrl+C`), убедитесь, что прежний процесс освободил порт gateway, затем выполните `pnpm --filter @blobbus/dashboard build` и `BB_ALLOW_LOCAL_HTTP=true node packages/ops/src/dev.ts serve --profile local-demo --json`. Не меняйте файлы `.next` под запущенным Next.js. При несовпадении хешей сборки можно перенести только сгенерированный `.next` в резервный временный каталог перед новой сборкой. Не удаляйте `.env`, credential files, SQLite и Docker volumes. Перезагрузите браузер без кэша после READY.

Проверка относится к REQ-UI-001/011/022 и REQ-OPS-003. Изолированные тесты: `node --test apps/dashboard/test/web-assets.test.mjs packages/ops/test/web-readiness.test.mjs` из корня на закреплённом Node. `pnpm test:dev` дополнительно выполняет GET каждого JS/CSS из страницы и проверяет 404 для отсутствующего chunk. Эти тесты не подменяют реальный браузерный прогон.
