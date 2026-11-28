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

`pnpm --filter @blobbus/demo-producer test:unit` проверяет восстановление после SIGKILL, параллельных writers, повтор ключа, переходы состояния, конкурирующих signers, WAL backup и открытие восстановленной БД. Для schema v1 миграция поддерживает пустое хранилище и проверенный повтор по checksum. Версии, которые приложение не распознаёт, требуют отдельной миграции.
