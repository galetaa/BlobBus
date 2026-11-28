# Локальный producer

SQLite 3.50.4 из Node 22.21.1 хранит задания, резервирование jobId, головы lane, immutable outbox и результаты идемпотентных бизнес-команд. Процесс подписания запускается отдельно. Секрет signer читается из файла, переданного через `--key-file`. Каждая БД обслуживает один локальный каталог.

Из корня репозитория можно повторить создание задания в новой БД:

```sh
pnpm install --frozen-lockfile
pnpm --filter @blobbus/demo-producer build
run_dir=$(mktemp -d)
producer=apps/demo-producer/dist/cli.js
node "$producer" migrate --db "$run_dir/producer.sqlite"
node "$producer" append --db "$run_dir/producer.sqlite" \
  --manifest fixtures/gpu-v1/application.json --sha256 "$(cat fixtures/gpu-v1/application.sha256)" \
  --schemas packages/config/schemas --pending-limit 64 --command fixtures/gpu-v1/create.json
```

Повтор `append` с тем же ключом и командой возвращает исходный eventId. Для своего deployment закрепите доверенный SHA-256 manifest отдельно от загружаемого файла, укажите свой test producer в grant и защищённый файл его ключа для `sign-pending` либо `sign-worker`. Команды signer принимают те же параметры db/manifest/sha256/schemas/pending-limit. `sign-pending` завершится после обработки накопленных записей. `sign-worker` проверяет очередь непрерывно.

Для отправки подписанной очереди запустите `dispatch-pending` или непрерывный `dispatch-worker` с теми же db/manifest/sha256/schemas/pending-limit и параметрами `--publisher URL --credential-file PATH`. После неизвестного результата worker повторяет исходные bytes. Команда `status` с этими же параметрами и `--event-id 0x…` проверяет metadata и читает состояние события у publisher. Для отправки нужен grant `events:publish`, для статуса — `events:read`. После приёма outbox хранит квитанцию и подписанный envelope в состоянии `ADMITTED`. [Запуск publisher](../publisher/README.md)

Fixture `gpu-v1` использует синтетический domain 31337 и публичный учебный signer из приложения C. Эталонное время в `event.json` фиксировано для теста. CLI при новой бизнес-команде использует фактическое время. Для JobFailed схема v1 принимает `EXECUTION_FAILED`, `TIMEOUT` и `CANCELLED`. Идентификатор схемы вычисляется из точных bytes файла. [Подписанный пример](../../fixtures/gpu-v1/event.json)

`pnpm --filter @blobbus/demo-producer test:unit` проверяет восстановление после SIGKILL, параллельных writers, повтор ключа, переходы состояния, конкурирующих signers, WAL backup и открытие восстановленной БД. Миграция поддерживает пустое хранилище и проверенный повтор по checksum. Версии, которые приложение не распознаёт, требуют отдельной миграции.

## Каталог черновиков JobDraft

Команда `migrate` открывает пустую БД или переносит producer v1 на v2. Она проверяет SHA-256 каждого ранее применённого SQL, переносит действующие резервации и восстанавливает пропущенные по таблице business jobs. Противоречие откатывает всю миграцию. До обновления сохраните отдельную резервную копию через SQLite online backup. Для восстановления откройте копию в отдельном каталоге, проверьте `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, квитанции команд и головы lane. Пример восстановления есть в тестах. [Миграция](migrations/002_drafts.sql) · [Проверки](test/drafts.test.mjs)

Для HTTP API нужны локальная control PostgreSQL со схемой пользователей и сессий и SQLite конкретного каталога. В ранее созданном кластере администратор однократно применяет [скрипт роли bb_job_auth](../../infra/postgres/job-auth-role.sql) перед миграцией control 005. Новый bootstrap включает этот шаг. Миграции применяет отдельная роль. Пример запуска из корня после создания producer DB выше:

```sh
BB_MIGRATION_DB_URL_FILE=/run/secrets/control_migration_url pnpm --filter @blobbus/db migrate control
BB_BIND_HOST=127.0.0.1 BB_PORT=8401 \
BB_DRAFT_CURSOR_KEY_FILE=/run/secrets/draft_cursor_key BB_JOB_SERVICE_KEY_FILE=/run/secrets/job_service_key \
BB_JOB_AUTH_DB_URL_FILE=/run/secrets/job_auth_url BB_JOB_SERVICE_SCOPES=jobs:read,jobs:write,jobs:publish \
node "$producer" serve --db "$run_dir/producer.sqlite" \
  --manifest fixtures/gpu-v1/application.json --sha256 "$(cat fixtures/gpu-v1/application.sha256)" \
  --schemas packages/config/schemas --pending-limit 64
```

Файл URL для runtime указывает на отдельный login в группе bb_job_auth с правом выполнения `control.lock_job_actor`. Файлы ключа курсора и служебного токена содержат два разных случайных 32-байтных значения в lowercase hex. BFF обращается к приватному адресу через серверный клиент `JobDraftClient` из `@blobbus/sdk/job-drafts` и передаёт текущую сессию пользователя. Все команды изменения требуют UUID idempotency key. При обрыве ответа повторите ту же команду с исходным ключом. Квитанция содержит идентификаторы, revision и результат операции. Актуальные поля задания доступны через отдельный GET. [Контракт HTTP](../../docs/24_LOCAL_CRUD_AND_CLOUD.md)

Список использует зафиксированный на пять минут снимок и возвращает его время. После удаления отдельный GET отвечает 404, просмотр ранее открытой страницы показывает её прежнее содержимое. После публикации ответ 202 содержит eventId и начальное состояние outbox. Поле `currentOutboxState` показывает состояние при чтении квитанции. За подпись и отправку отвечают `sign-worker` и `dispatch-worker`. [HTTP и SQLite в интеграционном тесте](test/integration/draft-api.test.mjs)

Результаты миграции, восстановления, проверки прав и остановки процесса приведены в [отчёте о каталоге](../../infra/evidence/local-draft-api.md).

## Подписанная граница потока

Миграция 003 добавляет журнал контрольных точек в SQLite. Передайте `prepare-checkpoint` общие параметры manifest, SQLite и `--command` с полями `commandKey` (UUID), `producer`, `producerEpoch`, `streamId`. По умолчанию команда фиксирует текущую голову outbox. Необязательный `lastSequence` выбирает существующую позицию или ноль. В обеих командах ниже используйте те же параметры manifest и SQLite.

1. Выполните `sign-checkpoint --command-key <UUID> --key-file <файл>` с ключом указанного producer.
2. Выполните `submit-checkpoint --command-key <UUID> --publisher <origin> --credential-file <файл>`. При потере ответа повторите команду с тем же UUID. SQLite сохранит идентификатор операции, а publisher вернёт исходную квитанцию.

В PostgreSQL роль миграций применяет control 008 и publisher 008. Для отправки назначьте ключу явный grant на app, producer, epoch и stream в `control.checkpoint_grants`. Для оплаты оператор включает `"relayCheckpoints": true` в файле `BB_DISPATCH_FEES_FILE`. Worker использует существующий бюджет плательщика и резервирует отдельную транзакцию типа 2 для каждой контрольной точки.

В разделе «События и восстановление» введите Checkpoint ID, чтобы проверить утверждение у независимого reader. Карточка показывает финальность включения, непрерывно проверенную позицию и диапазоны отсутствующих позиций. [Контракт API](../../docs/08_API.md)
