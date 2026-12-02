# Квалификация безопасности

Проверка включает production и development зависимости lockfile, секреты исходного дерева и все digest-pinned образы Compose/M0. `HIGH`, `CRITICAL` либо обнаруженный секрет блокируют gate. Отсутствующий image, неподтверждённый scanner, старая DB или изменение входов во время запуска дают `BLOCKED`, а не `PASSED`.

```sh
pnpm security:install -- --output /private/tools/trivy
pnpm security:scan -- --trivy /private/tools/trivy \
  --cache /private/trivy-cache --output /private/security-report \
  --scope all --refresh-database
```

Выходной каталог должен находиться **вне checkout** и ещё не существовать. По умолчанию сканируются обе платформенные Compose-конфигурации и M0; отсутствие engine не мешает удалённому чтению образов из registry. Разделение `--scope source` / `images` полезно для расследования, но source-only результат не закрывает полный gate.

`trivy.lock.json` закрепляет версию Linux amd64, официальные archive/binary SHA-256 и максимально допустимый возраст базы — 48 часов. Installer не исполняет загруженный shell script, извлекает только нужный regular executable и проверяет его хеш. Отдельный GitHub Actions job имеет только `contents: read` и сохраняет redacted evidence даже после неуспеха.

## Артефакты

`result.json` содержит время, версии, SHA базы, неизменность source inventory, фактическое покрытие и exit codes. `source-pins.json` закрепляет файлы, использованные при проверке. В публичный отчёт попадают CVE ID, package/version/fix, severity и место находки секрета. Значения `Match`, `Code`, содержимое строки и stack не сохраняются. Raw scanner JSON/log существует только во временном private каталоге и удаляется.

Изменившиеся файлы требуют нового запуска. Старые неуспешные результаты сохраняются; редактировать их в успешные запрещено. Отчёт с пустыми findings и `PASSED` означает именно результат выбранного scanner/database/time/scope, а не бессрочную гарантию безопасности.

## Установленные ограничения на 30 ноября 2026 года

Обновлены Fastify до `5.12.8`, AJV runtime до `8.18.0`; lockfile overrides закрывают старые вложенные AJV и minimatch. Проверенный source scan после этих исправлений: 305 packages, ноль обнаруженных vulnerabilities и secret findings. Последующие изменения должны пройти новый scan с собственным source inventory.

Исторические pinned контейнеры не проходят текущую проверку. Числа ниже — findings по package/location; это не количество уникальных уязвимостей и не оценка достижимости каждого пути эксплуатации.

| Образ | HIGH/CRITICAL findings | Секреты | Статус проверки |
|---|---:|---:|---|
| bitnamilegacy/minio, прежний digest | 441 | 0 | FAILED |
| ethereum/client-go, прежний digest | 75 | 0 | FAILED |
| postgres 17.12-bookworm, прежний digest | 145 | 1 | FAILED |
| sigp/lighthouse, прежний digest | 9 | 0 | FAILED |
| ethpandaops genesis generator, прежний digest | — | — | BLOCKED: registry input unavailable |

PostgreSQL finding указывает на встроенный `ssl-cert-snakeoil.key`. Реальные credentials установки не раскрывались. Этот файл не превращён в глобальное исключение scanner; пригодность TLS определяется отдельно фактической конфигурацией и проверкой сертификата.

Проверены и закреплены registry digests доступных кандидатов: PostgreSQL `17.12-alpine3.24`, Geth `v1.17.10`, Lighthouse `v8.3.3`. На той же базе они также содержат блокирующие findings (33, 4 и 2 соответственно). Переключение тега на «latest» проблему не закрывает. Образ MinIO `RELEASE.2025-10-15T17-29-55Z` в проверенном registry недоступен; официальный проект указывает сборку из исходников, а репозиторий архивирован.

Текущие действия promotion:

1. Получить исправленные образы или воспроизводимые собственные сборки с закреплёнными source/toolchain/base dependencies. Сохранить SBOM и build provenance.
2. Повторить scanner на точных final image digests. Исключения допускаются только как отдельное обоснованное решение по конкретному finding и области использования, а не как отключение scanner или всей severity.
3. Для PostgreSQL повторить SCRAM, migrations, restart/persistence и restore; для S3 — conditional writes, exact bytes, recovery и retention.
4. Для EL/CL повторить настоящую M0 capability qualification, type-2/type-3 execution, sidecars и finality на новых digests. Старые M0 evidence относятся только к старым binary/image fingerprints.
5. После квалификации обновить конфигурации и release manifest вместе с новыми evidence. До этого полный security/release gate остаётся открытым.

Первичные источники для решений: [Trivy v0.76.2](https://github.com/aquasecurity/trivy/releases/tag/v0.76.2), [Fastify releases](https://github.com/fastify/fastify/releases), [AJV releases](https://github.com/ajv-validator/ajv/releases), [minimatch advisory](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249), [Geth releases](https://github.com/ethereum/go-ethereum/releases), [Lighthouse releases](https://github.com/sigp/lighthouse/releases), [MinIO releases](https://github.com/minio/minio/releases), [официальные PostgreSQL images](https://hub.docker.com/_/postgres).
