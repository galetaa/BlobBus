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
