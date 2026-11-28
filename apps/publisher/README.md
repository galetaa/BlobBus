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
