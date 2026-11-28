# Восстановление локальных БД BlobBus

Для BB-056 доступны две команды. `pnpm backup:sqlite` сохраняет вместе базы demo-producer и demo-consumer. `pnpm backup:postgres` сохраняет схемы `publisher`, `reader` и `control` одной PostgreSQL. Каждый комплект проходит настоящее восстановление перед публикацией. Примеры ниже рассчитаны на Linux, Node.js и pnpm из корня репозитория, а для PostgreSQL — ещё и локальные серверные и клиентские утилиты PostgreSQL 17.12.

## Подготовка

Пусть `APP_DIR` указывает на каталог установки с файлами `producer.sqlite` и `consumer.sqlite`, `BACKUP_DIR` — на существующий закрытый каталог для зашифрованных копий в отдельном домене отказа, `RESTORE_DIR` — на пустой закрытый каталог на локальном диске. Установите `TMPDIR` на защищённый локальный том с местом для открытых копий и проверочного PostgreSQL-кластера. При аварийной остановке процесса оператор проверяет оставшиеся каталоги `.bb-private-*` на этом томе.

Сохраните ключ восстановления отдельно от комплектов. Для нового ключа выберите ещё не существующий файл. Следующая команда отказывается перезаписать существующий ключ.

```bash
(umask 077; set -o noclobber; openssl rand -hex 32 > "$RECOVERY_KEY")
```

Для совместного снимка всех пяти хранилищ остановите процессы, изменяющие приложение, включая sender, reader-worker, consumer, задания архива и административные операции. Дождитесь завершения транзакций. Оставьте запущенными сами хранилища. Команды ниже берут отдельные отсечки SQLite и PostgreSQL. При работающих между отсечками writers эти комплекты относятся к разным состояниям.

## Конфигурация и описание deployment

```bash
pnpm --silent backup:config create --config "$PROFILE_FILE" --output "$BACKUP_DIR"
pnpm --silent backup:config verify --bundle "$CONFIG_BUNDLE" --sha256 "$CONFIG_PIN"
```

Комплект сохраняет исходный профиль в `original.json`, application manifest, точные байты указанных в нём JSON Schema и политику приёма. Для сетевого профиля добавляется закреплённый deployment, для sender — файл комиссий. Проверка сверяет SHA-256, schemaId, domain, политику и закреплённые файлы офлайн. Путь и доверенный SHA-256 манифеста возьмите из результата создания.

Переносимый `profile.json` ссылается на ресурсы внутри комплекта и ожидает отдельно предоставленные секреты в `secrets/`. Команда копирует только перечисленные конфигурационные ресурсы. В `original.json` сохраняются исходные пути оператора. Этот комплект хранится открытыми файлами в закрытом каталоге, поэтому для переноса используйте защищённое хранилище. Работайте с отдельной копией переносимого профиля при подготовке нового хоста.

## SQLite

```bash
pnpm --silent backup:sqlite create --source "$APP_DIR" --output "$BACKUP_DIR" --key-file "$RECOVERY_KEY"
pnpm --silent backup:sqlite verify --bundle "$SQLITE_BUNDLE" --sha256 "$SQLITE_PIN" --key-file "$RECOVERY_KEY"
pnpm --silent backup:sqlite restore --bundle "$SQLITE_BUNDLE" --sha256 "$SQLITE_PIN" --key-file "$RECOVERY_KEY" --output "$RESTORE_DIR"
```

Сохраните `path`, `cutoff` и `sha256` из результата создания. Для проверки и восстановления подставьте сохранённые путь и хеш в `SQLITE_BUNDLE` и `SQLITE_PIN`. Доверенное значение хеша храните отдельно от комплекта. Оба файла SQLite должны работать в WAL. Команда захватывает writer locks в одном порядке, закрепляет две read transactions, освобождает writers и копирует из этих транзакций через SQLite Online Backup API. Ожидание каждого writer ограничено пятью секундами.

В комплект входят два файла AES-256-GCM и JSON с размерами, SHA-256, версиями схем, числами строк и хешами упорядоченных lane heads. При восстановлении проверяются теги, точные байты, хеши миграций, целостность SQLite и внешние ключи. Результат появляется в новом каталоге `offline-…` после проверки обоих файлов.

## PostgreSQL

Для создания укажите Unix socket конкретной установки, БД и login с правом `SET ROLE bb_migrator`. При SCRAM передайте путь к принадлежащему оператору файлу libpq через `PGPASSFILE` с правами 0400 или 0600. Для локального Compose имена БД и login равны `blobbus` и `bb_install_migrator`. Утилиты восстановления используют собственный сокет и обходятся без исходного сервера и его credentials.

```bash
PGHOST="$PG_SOCKET" PGDATABASE=blobbus PGUSER=bb_install_migrator PGPASSFILE="$PG_PASSFILE" \
  pnpm --silent backup:postgres create --output "$BACKUP_DIR" --key-file "$RECOVERY_KEY"
pnpm --silent backup:postgres verify --bundle "$PG_BUNDLE" --sha256 "$PG_PIN" --key-file "$RECOVERY_KEY"
pnpm --silent backup:postgres restore --bundle "$PG_BUNDLE" --sha256 "$PG_PIN" --key-file "$RECOVERY_KEY" --output "$RESTORE_DIR"
```

Подставьте путь и SHA-256 манифеста из результата создания. `pg_dump` и контрольная выборка читают один экспортированный PostgreSQL-снимок. При проверке команда создаёт отдельный кластер, воспроизводит групповые роли, загружает dump одной транзакцией и проверяет миграции. Она сверяет хеш строк всех трёх схем, владельцев, grants и флаги SECURITY DEFINER. Проверка identity sequences выявляет следующий номер, который уже занят восстановленной строкой.

После `restore` каталог `offline-…/data` содержит остановленный PostgreSQL-кластер с БД `bb_drill`. Правила `pg_hba.conf` этого кластера отклоняют подключения. Дальнейшее provision login и включение доступа относятся к вводу в эксплуатацию. При `verify` проверочный кластер удаляется. Для одноразового учения непосредственно от источника с теми же `PGHOST`, `PGDATABASE`, `PGUSER` и `PGPASSFILE` доступна команда `pnpm --silent drill:postgres`.

## Если проверка завершилась ошибкой

При `BACKUP_MANIFEST_MISMATCH` сверьте комплект с независимо сохранённым хешем. При `SOURCE_WAL_REQUIRED` сверьте путь и режим базы. При `POSTGRES_CAPTURE_FAILED` проверьте сокет, login, доступ к трём схемам и свободное место. При `POSTGRES_RESTORE_FAILED` проверьте версии миграций, место для временного кластера и непротиворечивость identity sequences. Для любого неуспешного результата сохраните предыдущую verified-копию.

Для копирования raw bytes из основного S3 в резервный выполните `pnpm archive:export` с границами финализированного диапазона и сохраните опись вместе с комплектами БД. [Параметры и проверка архивной копии](../../packages/archive/README.md#копия-защищённого-диапазона)

Эти операции покрывают БД. При потере всей установки дополнительно нужны deployment, application manifest, схемы событий, конфигурация и защищённый диапазон raw archive. Отдельно восстанавливаются секреты. До возобновления записи сверьте сохранённые nonce families, receipts и бюджеты с канонической сетью, а внешние business effects после отсечки — с downstream ledger. Порядок разбирательства и критерии полного G5 определены в [RB-09](../../docs/15_RUNBOOKS.md#rb-09-восстановление-из-backup-и-dr-учение) и [главе 14](../../docs/14_DEVOPS.md).

В CI сценарии `pnpm test:backup:sqlite` и `pnpm test:backup:postgres` используют временные реальные базы. Для измерения на финализированном задании задайте `BB_TEST_LOCAL_DRILL=1` при запуске `pnpm test:dev:electra`. Стенд останавливает приложения перед снятием копий и записывает результат в `publication.recovery` в файле `application.json` каталога прогона.
