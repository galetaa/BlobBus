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

Команда запускает PostgreSQL 17.12 и MinIO во внутренней сети Compose, ждёт готовности обоих сервисов, создаёт раздельные SQL login и bucket `blobbus-archive`. Эта часть стенда обслуживает хранилища. Образы закреплены по OCI digest в [Compose](../compose/compose.yaml). Квалифицированный здесь бинарный файл MinIO сообщает commit `7ced9663e6a791fef9dc6be798ff24cda9c730ac`. Порты хранилищ остаются внутри сети Docker. Серверы работают от непривилегированных UID с read-only корневой файловой системой.

При первом запуске создаётся закрытый каталог профиля в `$XDG_STATE_HOME/blobbus` (по умолчанию `~/.local/state/blobbus`). Чтобы выбрать другое расположение, задайте `BB_INFRA_STATE_DIR` перед всеми тремя командами. Его абсолютный путь и профиль определяют имя Compose-проекта. На Linux сокет PostgreSQL размещается в подкаталоге `socket/`. Каждой SQL-роли соответствует собственный файл DSN в `credentials/`. Команда миграции автоматически выбирает `migrator.url` этой установки. Храните каталог вместе с резервными копиями соответствующих томов в защищённом хранилище.

Повторный `infra:up` использует прежние учётные данные. `infra:down` сохраняет именованные тома PostgreSQL и MinIO. Команда `pnpm test:infra` в отдельном временном проекте дважды выполняет запуск, записывает объект S3, останавливает хранилища, повторно проверяет SQL-версии и сравнивает содержимое объекта после запуска. Для этой проверки нужен локальный Docker Engine с Compose.

## Миграции локальной установки

Для отдельно развёрнутой базы администратор выделенной PostgreSQL один раз применяет `infra/postgres/bootstrap.sql` и создаёт отдельный login с членством в `bb_migrator`. Передайте путь к защищённому файлу DSN в `BB_MIGRATION_DB_URL_FILE`. Проверьте выбранную БД и запустите `pnpm db:migrate -- --profile local-demo --json`. Для частного CA укажите `BB_MIGRATION_TLS_CA_FILE`. Команда поддерживает Unix socket, loopback и TCP с проверкой сертификата. Удалённый TCP всегда требует TLS. Для TCP в `testnet`, `prod-like` и `course-demo` TLS требуется и при использовании loopback.

Команда проверяет полномочия login и последовательно применяет схемы control, publisher, reader. Для каждой схемы в одной транзакции берётся advisory lock, сверяются уже применённые SQL-файлы и записываются новые версии, имена, SHA-256 и время в `schema_migrations`. Отчёт содержит исходную и итоговую версии и количество применённых файлов по каждой подтверждённой схеме. При сбое он указывает этап и завершённые схемы. После восстановления соединения повторите ту же команду для той же установки. Для несовпадающего digest сначала установите причину расхождения по архиву релиза. Код 3 означает отсутствие полномочий. У облачной БД отдельный владелец и команда `pnpm db:migrate:cloud`.

## Проверка профиля на приватной Electra

Для запущенной квалифицированной сети с развёрнутым BB-1 Registry задайте `BB_DEPLOYMENT_MANIFEST_FILE`, доверенный `BB_DEPLOYMENT_MANIFEST_SHA256`, `BB_EL_URL_FILE` и `BB_CL_URL_FILE`. Команда `pnpm --silent test:profile:devnet` строит временный синтетический application manifest для этого домена и запускает обычный `config:validate`. Затем она повторяет запрос с другим ожидаемым хешем runtime-кода и самостоятельно пересчитанным пином изменённого файла. Обе попытки читают одну и ту же сеть.

На приватной сети с chainId 4311928 команда подтвердила настоящий Registry с кодом выхода 0 и отвергла изменённый runtime hash с кодом 6. Сохранены genesis, транзакция развёртывания, block hash и хеши публичной конфигурации. [Протокол проверки Electra](../evidence/profile-electra.json)

В чистой копии коммита `a93eb61` прошли 14 команд, включая установку по lockfile, перезапуск хранилищ, Foundry, архив, миграции и браузерные сценарии. Проверка cloud в этом прогоне использовала отдельную локальную PostgreSQL с TLS и RLS. [Команды, коды выхода и проверенные версии](../evidence/ops-clean-checks.json)
