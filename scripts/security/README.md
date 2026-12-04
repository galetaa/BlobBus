# Квалификация безопасности

Проверка включает production и development зависимости lockfile, секреты исходного дерева и все digest-pinned образы Compose/M0. `HIGH`, `CRITICAL` либо обнаруженный секрет блокируют gate. Отсутствующий image, неподтверждённый scanner, старая DB или изменение входов во время запуска дают `BLOCKED`, а не `PASSED`.

```sh
pnpm security:install -- --output /private/tools/trivy
pnpm security:scan -- --trivy /private/tools/trivy \
  --cache /private/trivy-cache --output /private/security-report \
  --scope all --refresh-database
```

Выходной каталог должен находиться **вне checkout** и ещё не существовать. По умолчанию сканируются обе платформенные Compose-конфигурации и M0; отсутствие engine не мешает удалённому чтению образов из registry. Разделение `--scope source` / `images` полезно для расследования, но source-only результат не закрывает полный gate.

`trivy.lock.json` закрепляет версию Trivy для Linux amd64 и arm64, официальные SHA-256 архива и исполняемого файла для каждой архитектуры и максимально допустимый возраст базы — 48 часов. Installer не исполняет загруженный shell script, извлекает только нужный regular executable и проверяет его хеш. Отдельный GitHub Actions job имеет только `contents: read` и сохраняет redacted evidence даже после неуспеха.

## Артефакты

`result.json` содержит время, версии, SHA базы, неизменность source inventory, фактическое покрытие и exit codes. `source-pins.json` закрепляет файлы, использованные при проверке. В публичный отчёт попадают CVE ID, package/version/fix, severity и место находки секрета. Значения `Match`, `Code`, содержимое строки и stack не сохраняются. Raw scanner JSON/log существует только во временном private каталоге и удаляется.

Изменившиеся файлы требуют нового запуска. Старые неуспешные результаты сохраняются; редактировать их в успешные запрещено. Отчёт с пустыми findings и `PASSED` означает именно результат выбранного scanner/database/time/scope, а не бессрочную гарантию безопасности.

## Повторная проверка от 4 декабря 2026 года

В опубликованном CI пять блокирующих находок относились к `ws`, `cross-spawn` и `minimatch`. Для этого выпуска в корневом lockfile закреплены `ws@8.23.0`, `cross-spawn@7.1.0` и `minimatch@11.0.8`; отдельный M0 lockfile также закрепляет `ws@8.23.0`. Повторный локальный Trivy source scan публичного дерева с обновлёнными lockfiles проверил 305 packages и вернул ноль находок.

Для `--scope images|all` scanner подготавливает Java artifact index до начала offline-проверок, записывает SHA-256 и metadata обеих баз в `result.json` и сверяет байты после завершения. Для Java index применяется его опубликованный срок `NextUpdate`. Уязвимости определяются по vulnerability DB с прежним лимитом возраста 48 часов. Свежий cache без Java index ранее останавливал разбор JAR в genesis-generator. С полным index на закреплённом образе обнаружены 341 HIGH и 13 CRITICAL.

В исходном запуске кандидат PostgreSQL 17.12 Alpine 3.24 с digest `sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` содержал 39 HIGH и 1 CRITICAL. Образ Legacy MinIO 2025.7.23-debian-12-r5 содержал 425 блокирующих находок. [Результаты исходного запуска](https://github.com/galetaa/BlobBus/actions/runs/47380280474).

В повторном запуске с образами BlobBus из GHCR прошли все восемь проверок Trivy. Они охватили исходное дерево, три образа для Electra на amd64 и два образа хранилищ на amd64 и arm64. Для SILO отчёт каждой архитектуры сохраняет одну исходную HIGH и решение по исправлению, привязанное к точному digest. [Результаты проверок и публикаций](../../R1_STATUS.md), [проверка исправления SILO](silo-review.md).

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

## Сборка образа для стенда

В GitHub Actions запустите `Publish qualified runtime image` на ветке `main` и выберите компонент. PostgreSQL и MinIO собираются и проходят собственный `smoke.sh` на двух нативных Linux runners, amd64 и arm64. Geth, Lighthouse и генератор genesis проходят квалификацию M0 для Linux amd64.

На каждом runner Trivy проверяет образ по локальному Docker image ID, сверяет архитектуру и формирует CycloneDX SBOM. Пустая опись пакетов, несовпадение ID или платформы, секрет либо блокирующая уязвимость останавливают публикацию. В артефакте `<компонент>-linux-<архитектура>-qualification` сохраняются сведения о базах, результаты сканирования, SBOM и `publication.json` с адресом образа по digest. Workflow скачивает его с GHCR и сверяет config digest и ревизию исходников.

После успешной проверки обеих архитектур PostgreSQL или MinIO отдельный job собирает индекс из подтверждённых platform manifest digests одного коммита, читает его обратно по digest и сверяет оба дочерних манифеста. Артефакт `<компонент>-multiarch-publication` содержит адрес индекса и ссылки на оба образа и их SBOM. Для Compose используйте digest индекса. Общая проверка `--scope images` или `all` сканирует обе архитектуры новых ссылок GHCR из Compose, а образы M0 проверяет для linux/amd64. Перед сменой конфигурации стенда дополнительно проверьте совместимость сервисов и доступность образа из среды установки.

## Подготовка SILO к независимой проверке

Workflow `Prepare SILO review candidates` имеет только право чтения репозитория. Он выполняет нативный smoke-тест и полный открытый для диагностики результат сканирования на обеих архитектурах. При единственном ожидаемом сообщении HIGH в серверном модуле SILO и отсутствии найденных секретов он сохраняет точную копию образа, его config digest и manifest digest, SBOM, версии баз и контрольные суммы. Состояние сканирования остаётся `FAILED`, а состояние сохранённого кандидата — `AWAITING_INDEPENDENT_REVIEW`. Образы находятся в сжатых артефактах `silo-amd64-review` и `silo-arm64-review`. Проверяющий может скачать каждый артефакт, независимо сопоставить бинарные файлы с исходной версией и исправлением, затем оформить решение для конкретных digest.

После независимой проверки обоих сохранённых образов проверяющий фиксирует методику, источники, проверенные файлы, SHA-256 и решение в `scripts/security/silo-review.md`. Команда `silo_review.py draft` читает две квитанции из каталогов `silo-amd64-review` и `silo-arm64-review`, связывает их с контрольной суммой этого документа и формирует проект OpenVEX. Автор проверяет точные значения и фиксирует решение в `scripts/security/silo-vex.json`. Публикация SILO требует обоих файлов из доверенной ветки.

```sh
python3 -B scripts/security/silo_review.py draft --directory /private/preparation-artifacts \
  --author "$REVIEWER" --timestamp "$REVIEWED_AT" --status-notes "$REVIEW_FINDINGS" \
  > scripts/security/silo-vex.json
```

При публикации workflow проверяет исходный GitHub run, SHA-256 архива и квитанции для текущей платформы, загружает точный образ, повторяет smoke и сканирование и передаёт исходный manifest в GHCR с сохранением digest. В результате сканирования отдельно указаны исходное число блокирующих находок, число находок с проверенным обоснованием и остаток. Полный список безопасных сведений о находках остаётся в отчёте. При продвижении индекса добавьте его полученный digest в `x-blobbus-review.indexDigest` вместе с новыми ссылками в Compose. Удалённая проверка сопоставляет точный адрес индекса, оба дочерних manifest и config текущей платформы. Другой HIGH/CRITICAL или найденный секрет блокирует выпуск.
