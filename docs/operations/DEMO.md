# Воспроизводимый демонстрационный запуск

`pnpm demo:run` работает с уже запущенным приложением через настоящий BFF, пользовательский сеанс, CSRF, scoped grants и штатные durable receipts. Прямой вставки записей в таблицы нет.

Сначала создайте первого администратора через интерфейс и выполните `pnpm ops -- session login --profile … --credentials-file …` с `BB_OPS_SESSION_FILE`, как описано в операторском руководстве. Файл сеанса принадлежит текущему пользователю, имеет права `0600` и закрепляет точный origin. Пароль или cookie не передаются аргументом демонстрационной команды.

## Локальная публикация

```sh
export BB_OPS_SESSION_FILE=/private/operator-session.json
pnpm demo:run -- --profile local-demo --scenario outbox --dry-run
pnpm demo:run -- --profile local-demo --scenario outbox
# Эквивалентный удобный вызов:
make demo
```

Сценарий выбирает разрешённую текущему оператору lane и service class из manifest, создаёт черновик, изменяет его с expected revision, публикует и повторяет ту же publish-команду с исходным idempotency key. Проверяются draft/event identity и состояние локального outbox. Результат имеет `evidenceScope=LOCAL_DURABLE_PUBLICATION`; это проверка реального CRUD/outbox, не свидетельство chain inclusion или consumer delivery.

## Полный сетевой путь

```sh
pnpm demo:run -- --profile local-full --config /private/profile.json \
  --scenario happy-path --timeout-seconds 1800
```

Нужны квалифицированная частная сеть `local-electra`, pinned deployment, настроенные producer signer/intake, publisher sender и consumer. Перед созданием события выполняется штатная проверка deployment и источников цепочки. Профиль с публичной testnet и платной отправкой этой командой не используется. Для operator нужны `jobs:read`, `jobs:write`, `jobs:publish`, `events:read`, `deliveries:read` и точные job grants.

Успех требует receipt независимого consumer для **того же** event ID: `APPLIED`, бизнес-состояние `CREATED`, `acknowledged=true`. Ожидание финальности/доставки отображается как `WAITING`; истечение timeout возвращает код `4`, а не фиктивный успех. Настройки финальности сценарий не сокращает.

## Повтор после сбоя

До первой записи сохраняется private journal с run ID, origin, actor, manifest hash и точным телом команды. Ключи трёх команд детерминированы этим контекстом. После потери ответа повторите:

```sh
pnpm demo:run -- --profile local-demo --scenario outbox --run-id 'исходный-UUID'
```

Для одного run ID сохраняются `UUID.json`, `UUID.result.json` и, при сбое, `UUID.failure.json`. По умолчанию они лежат в `demo-runs` каталога установки; `--output` задаёт другой private каталог. Старые failure observations сохраняются после успешного resume. Результат содержит реальные operation IDs и idempotency keys для проверки receipts. Одновременно выполнять один run ID запрещено. Оставшийся после crash lock удаляется только после проверки, что другой процесс завершён.

Новая session cookie того же пользователя допустима. Смена пользователя, origin, сценария или manifest для существующего journal блокирует resume. Изменение прав проверяется заново сервером. Для независимой новой демонстрации используется новый run ID.

Интеграционный тест `pnpm test:demo` поднимает настоящие BFF/producer и PostgreSQL/SQLite, затем теряет HTTP ответ **после** фактической публикации. Resume сохраняет один event и три command receipts. Fixture-профиль не может получить результат полного сетевого сценария.
