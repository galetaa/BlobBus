# Восстановление локальных БД BlobBus

Для BB-056 доступны отдельные и полные копии. `pnpm backup:sqlite` сохраняет вместе базы demo-producer и demo-consumer; `pnpm backup:postgres` — схемы `publisher`, `reader` и `control` одной PostgreSQL. [Полный backup](../../docs/operations/FULL_BACKUP.md) согласует эти stores с конфигурацией и независимыми raw archive bytes. Каждый комплект проходит настоящее восстановление перед публикацией. Примеры ниже рассчитаны на Linux, Node.js и pnpm из корня репозитория, а для PostgreSQL — ещё и локальные серверные и клиентские утилиты PostgreSQL 17.12.

## Подготовка

Пусть `APP_DIR` указывает на каталог установки с файлами `producer.sqlite` и `consumer.sqlite`, `BACKUP_DIR` — на существующий закрытый каталог для зашифрованных копий в отдельном домене отказа, `RESTORE_DIR` — на пустой закрытый каталог на локальном диске. Установите `TMPDIR` на защищённый локальный том с местом для открытых копий и проверочного PostgreSQL-кластера. При аварийной остановке процесса оператор проверяет оставшиеся каталоги `.bb-private-*` на этом томе.

Сохраните ключ восстановления отдельно от комплектов. Для нового ключа выберите ещё не существующий файл. Следующая команда отказывается перезаписать существующий ключ.

```bash
(umask 077; set -o noclobber; openssl rand -hex 32 > "$RECOVERY_KEY")
```

Для совместного снимка всех пяти хранилищ **отдельными командами ниже** остановите процессы, изменяющие приложение, включая sender, reader-worker, consumer, задания архива и административные операции. Дождитесь завершения транзакций. Оставьте запущенными сами хранилища. Эти команды берут отдельные отсечки SQLite и PostgreSQL. При работающих между отсечками writers комплекты относятся к разным состояниям. Единый full-backup использует собственный PostgreSQL writer barrier и SQLite Online Backup snapshots; его процедура описана отдельно.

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

Для создания укажите Unix socket конкретной установки, БД и login с правом `SET ROLE bb_migrator`. При SCRAM передайте путь к принадлежащему оператору файлу libpq через `PGPASSFILE` с правами 0400 или 0600. Для локального Compose имена БД и login равны `blobbus` и `bb_install_migrator`. Утилиты восстановления используют отдельный изолированный кластер и обходятся без исходного сервера и его credentials.

```bash
PGHOST="$PG_SOCKET" PGDATABASE=blobbus PGUSER=bb_install_migrator PGPASSFILE="$PG_PASSFILE" \
  pnpm --silent backup:postgres create --output "$BACKUP_DIR" --key-file "$RECOVERY_KEY"
pnpm --silent backup:postgres verify --bundle "$PG_BUNDLE" --sha256 "$PG_PIN" --key-file "$RECOVERY_KEY"
pnpm --silent backup:postgres restore --bundle "$PG_BUNDLE" --sha256 "$PG_PIN" --key-file "$RECOVERY_KEY" --output "$RESTORE_DIR"
```

Подставьте путь и SHA-256 манифеста из результата создания. `pg_dump` и контрольная выборка читают один экспортированный PostgreSQL-снимок. При проверке команда создаёт отдельный кластер, воспроизводит групповые роли, загружает dump одной транзакцией и проверяет миграции. Она сверяет хеш строк всех трёх схем, владельцев, grants и флаги SECURITY DEFINER. Проверка identity sequences выявляет следующий номер, который уже занят восстановленной строкой.

После `restore` каталог `offline-…/data` содержит остановленный PostgreSQL-кластер с БД `bb_drill`. Правила `pg_hba.conf` этого кластера отклоняют подключения. Дальнейшее provision login и включение доступа относятся к вводу в эксплуатацию. При `verify` проверочный кластер удаляется. Для одноразового учения непосредственно от источника с теми же `PGHOST`, `PGDATABASE`, `PGUSER` и `PGPASSFILE` доступна команда `pnpm --silent drill:postgres`.

### Native loopback и переносимые интеграционные проверки

На Linux-хосте, где недоступны Unix sockets, исходная локальная БД может быть задана как `PGHOST=127.0.0.1` с явным `PGPORT` и закрытым `PGPASSFILE`. Этот вариант требует PostgreSQL/libpq 17 и SCRAM-SHA-256: `PGREQUIREAUTH=scram-sha-256` отвергает сервер, который предлагает `trust`. Произвольные удалённые адреса для локального store не принимаются. Remote cloud store по-прежнему требует CA и TLS `verify-full`.

Укажите `BB_PG_RESTORE_TRANSPORT=tcp` для временного восстановительного кластера. Он слушает только `127.0.0.1` на свободном порту, использует новые случайные credentials и SCRAM. Unix socket остаётся вариантом по умолчанию. Перед публикацией удаляются временные password/passfile и verifier администратора, кластер останавливается, а HBA заменяется на deny-all. Пароли и logins источника не переносятся.

Для тестов доступен явный `BB_TEST_PG_TRANSPORT=tcp`; автоматического обхода ошибочной конфигурации нет:

```bash
BB_TEST_PG_TRANSPORT=tcp pnpm test:backup:postgres
BB_TEST_PG_TRANSPORT=tcp pnpm test:backup:cloud
BB_TEST_PG_TRANSPORT=tcp pnpm --filter @blobbus/dashboard test:policy
```

Test harness создаёт собственный кластер и отдельные SCRAM logins, затем удаляет их вместе с данными. `PGHOST` содержит только адрес подключения; `BB_TEST_PG_RUN_DIR` указывает на закрытый каталог запуска, `BB_TEST_PG_DATA_DIR` — на действительный каталог PostgreSQL. Release preparation принимает тот же явный test transport, не наследуя адрес или credentials исходной БД. Эти native проверки подтверждают поведение приложения и recovery; квалификация Docker deployment выполняется своим gate.

## Прикладная PostgreSQL рабочего пространства

Для BB-082 используйте адрес прямого PostgreSQL-подключения к согласованному проекту с поддержкой экспортированных снимков. Нужны доверенный файл CA, login с правом `SET ROLE bb_cloud_migrator` и отдельный пароль в закрытом файле libpq. Для Supabase подтвердите настройки соединения и права на конкретном проекте. Передайте имена и пути через окружение.

```bash
PGHOST="$CLOUD_PG_HOST" PGPORT="$CLOUD_PG_PORT" PGDATABASE="$CLOUD_PG_DATABASE" PGUSER="$CLOUD_BACKUP_LOGIN" \
  PGSSLROOTCERT="$CLOUD_TLS_CA_FILE" PGPASSFILE="$CLOUD_BACKUP_PASSFILE" \
  pnpm --silent backup:cloud create --output "$BACKUP_DIR" --key-file "$RECOVERY_KEY"
pnpm --silent backup:cloud verify --bundle "$CLOUD_BUNDLE" --sha256 "$CLOUD_PIN" --key-file "$RECOVERY_KEY"
pnpm --silent backup:cloud restore --bundle "$CLOUD_BUNDLE" --sha256 "$CLOUD_PIN" --key-file "$RECOVERY_KEY" --output "$RESTORE_DIR"
```

Создание читает только схему `bb_cloud` по TLS с проверкой имени. Упакованные таблицы, роли-владельцы объектов, права, функции и политики RLS сверяются с одним repeatable-read снимком. Проверка повторно открывает копию отдельным runtime-login, проверяет доступ к профилю и квитанции при наличии данных, а также изоляцию акторов. Права входа в восстановленный кластер закрываются перед публикацией каталога. Для работы приложения после восстановления нужны сохранённая конфигурация установки, отдельные локальные идентификаторы и исходный серверный ключ дайджестов команд.

Локальная репетиция `pnpm test:backup:cloud` прошла на двух изолированных кластерах. В копии прежняя команда вернула исходную квитанцию, конфликт устаревшей версии был отклонён, а следующая разрешённая запись обновила только копию. Фактическое время восстановления и проверки составило 1444 мс для этого набора. Для RPO/RTO провайдера нужны измерения на целевом проекте. [Результат репетиции](../evidence/workspace-restore.json)

## Если проверка завершилась ошибкой

### Проверка requested producer prefix и локальных stores

`pnpm ops -- recovery verify --target '<operator full-restore target>' --checkpoint-set '<owner-only JSON file>'` проверяет больше, чем checksum архива. Native restore сохраняет `postgres/reader-evidence.jsonl`: точные Reader context/scan/finality observations, подписанные checkpoints, subscription cursors и ACK receipts. Поток связан с восстановленным logical SHA-256 и собственным footer checksum; это наблюдения восстановленной БД, а не самостоятельное доказательство текущей canonicality.

Операторская проверка сверяет указанные пары lane/checkpoint, реальные подписи, SATISFIED/finalized/clean projection и текущие EL/CL canonical blocks/Registry logs. Она заново проверяет consumer inbox, воспроизводит текущий GPU handler в отдельной SQLite, сопоставляет business projection/cursors и ACK localCommitId. Producer outbox и checkpoint history также воспроизводятся из исходных immutable полей, с проверкой digest, подписей и lane heads. Target остаётся остановленным и неизменённым; копии для SQLite replay удаляются.

Нужно перечислить все subscriptions локального consumer. Reader-ahead, пропущенный checkpoint, invalid signature, dirty projection, несовпадающий ACK/inbox и подмена target блокируют verification. Consumer-ahead даёт явный safe redelivery range; внешние эффекты и direct nonce families требуют отдельного reconciliation. Успех ограничен requested prefixes и локальными stores. [Формат JSON, команды и точные ограничения](../../docs/operations/READER_RECOVERY.md#3-закрепить-набор-producer-checkpoints).

Операторский restore принимает новый **точный** target, а низкоуровневые `backup:postgres/sqlite restore --output` — существующий parent для нового `offline-*` каталога. Повтор той же операторской команды возвращает исходную receipt; существующий target без неё означает `UNKNOWN_REQUIRES_INSPECTION`, а не разрешение на overwrite. Hash inventory защищает все retained bytes. Эти операции не активируют новое окружение и не подменяют отдельную сетевую/эксплуатационную DR квалификацию.

### Диагностические коды

При `BACKUP_MANIFEST_MISMATCH` сверьте комплект с независимо сохранённым хешем. При `SOURCE_WAL_REQUIRED` сверьте путь и режим базы. При `POSTGRES_CAPTURE_FAILED` проверьте сокет, login, доступ к трём схемам и свободное место. При `POSTGRES_RESTORE_FAILED` проверьте версии миграций, место для временного кластера и непротиворечивость identity sequences. Для любого неуспешного результата сохраните предыдущую verified-копию.

Для копирования raw bytes из основного S3 в резервный выполните `pnpm archive:export` с границами финализированного диапазона и сохраните опись вместе с комплектами БД. [Параметры и проверка архивной копии](../../packages/archive/README.md#копия-защищённого-диапазона)

Эти операции покрывают БД. При потере всей установки дополнительно нужны deployment, application manifest, схемы событий, конфигурация и защищённый диапазон raw archive. Отдельно восстанавливаются секреты. До возобновления записи сверьте сохранённые nonce families, receipts и бюджеты с канонической сетью, а внешние business effects после отсечки — с downstream ledger. Порядок разбирательства и критерии полного G5 определены в [RB-09](../../docs/15_RUNBOOKS.md#rb-09-восстановление-из-backup-и-dr-учение) и [главе 14](../../docs/14_DEVOPS.md).

В CI сценарии `pnpm test:backup:sqlite` и `pnpm test:backup:postgres` используют временные реальные базы. Для измерения на финализированном задании задайте `BB_TEST_LOCAL_DRILL=1` при запуске `pnpm test:dev:electra`. Стенд останавливает приложения перед снятием копий и записывает результат в `publication.recovery` в файле `application.json` каталога прогона.

## Результат учения

На частной Electra браузер опубликовал JobDraft. После финализации и ACK стенд остановил девять приложений, снял копии и восстановил базы в новые каталоги. В producer сохранились публикация и подпись длиной 65 байт. В consumer остались один бизнес-результат, его исходный localCommitId и подтверждённый ACK. Изолированная PostgreSQL совпала с контрольным снимком по данным и проверяемым правам. Измеренное время восстановления и проверки составило 5 мс для пары SQLite и 1 077 мс для PostgreSQL на этом объёме. Комплект конфигурации прошёл проверку десяти файлов. Полный RTO до возобновления обработки требует отдельного учения с переключением установки.

Десять команд в чистой копии исходного коммита завершились с кодом 0. В отдельном тесте двух MinIO через read-only credential второго сервера прочитаны все 131 072 байта blob. Связанные требования — REQ-APP-014, REQ-DATA-024 и компоненты REQ-NFR-004. [Идентификаторы сети, хеши комплектов, границы проверки и команды](../evidence/local-storage-recovery.json)

## Если после отсечки занят следующий nonce

Для REQ-REL-015 и T-DATA-006 предусмотрены две команды publisher. Выполните их на восстановленной БД с текущей схемой. Native restore сначала проверяет точный исторический append-only ledger и исходный logical digest; до этой проверки он не применяет новые миграции. Поддерживаются известные prefix начиная с publisher 11, reader 22 и control 22. Неизвестный future version, изменённый name/digest или несовместимый prefix отклоняются.

`migrationRequirements: {publisher, reader, control}` показывает, какой store требует обновления до версии текущего release. Совместимый `publisherMigrationRequired` равен полю publisher; он больше не означает исключительно переход 11→12. Эти флаги сохраняются в native/full restore result и в операторской immutable receipt. Например, исходная курсовая publisher20/reader22 сохраняется побайтно по logical fingerprint, но актуальному main после reader023/024 и новых publisher migrations нужны additive upgrades. Сохраните sealed target, сделайте отдельную рабочую копию, provision защищённый migration login и выполните штатные `db:migrate:*` перед запуском новых сервисов. Действующие резервирования, попытки и остатки бюджета не обнуляются.

Оставьте старый sender остановленным. Укажите закреплённые `BB_APP_MANIFEST_FILE`, `BB_APP_MANIFEST_SHA256`, `BB_SCHEMA_DIR`, `BB_DEPLOYMENT_MANIFEST_FILE`, `BB_DEPLOYMENT_MANIFEST_SHA256`, `BB_EL_URL_FILE`, `BB_CL_URL_FILE` и `BB_RPC_SOURCE_ID`. Сторону БД задают `BB_PUBLISHER_DB_URL_FILE`, `BB_CONTEXT_ID` и `BB_SIGNER_ACCOUNT_ID`. Ключ подписи для расследования не требуется.

```bash
pnpm --filter @blobbus/publisher exec node dist/cli.js investigate-nonce
pnpm --filter @blobbus/publisher exec node dist/cli.js record-nonce-evidence
```

Первая команда читает состояние аккаунта и квитанцию. Если `next_nonce` из снимка уже занят, она находит блок, где nonce был израсходован. Если счётчик согласован, команда проверяет старейшую открытую family с уже добытым nonce. Для разбора конкретной позиции укажите десятичный `BB_INVESTIGATE_NONCE` от initial nonce до последнего добытого включительно. Если Geth удалил промежуточное состояние аккаунта, команда ищет отправителя и nonce по каноническим блокам оставшегося диапазона и сверяет найденную транзакцию с квитанцией. При отсутствии самих блоков требуется доверенный источник с нужной историей.

Сопоставьте transaction hash, block hash, адрес назначения, хеш calldata и blob versioned hashes с вхождением у независимого reader. `actualWei` рассчитан по наблюдаемой квитанции. Финальность устанавливается отдельно. Если квитанция принадлежит сохранённой generation, ответ содержит `KNOWN_MINED_GENERATION`. Состояние `NO_UNRESERVED_MINED_NONCE` описывает проверенное положение счётчика.

Вторая команда заново получает доказательства. Для неизвестной транзакции она в одной транзакции PostgreSQL фиксирует остановку аккаунта и наблюдение в `publisher.recovery_nonce_observations`. Ключ строки включает аккаунт, nonce и block hash. Повтор сохраняет исходное время наблюдения. При наблюдении другой ветви история прежнего блока сохраняется. Код выхода 6 означает, что обнаружен неизвестный расход nonce или действует остановка. В таком случае и после успешной записи доказательств новый nonce, денежный ledger и резервы требуют отдельного решения по RB-09.

`pnpm test:dr:electra` выполняет учение на новом частном genesis. Оно снимает зашифрованную копию до отправки, дожидается канонического вхождения, останавливает приложения и поднимает из копии отдельный кластер. Восстановленный reader пересканирует пропуск через собственные права, EL и CL. Команда сохраняет результат в `publication.staleBackup` файла `application.json`, рядом с контрольной квитанцией исходной установки.

В контрольном прогоне снимок предшествовал остановке на 16,194 с. За 5,139 с из него восстановили БД, зафиксировали остановку отправителя и квитанцию расхода nonce 0, а независимый reader повторно обнаружил событие в блоке 10. На момент проверки блок ожидал финальности. Измерение заканчивается до возобновления отправки. Для воспроизведения используйте Git checkout указанного коммита: deploy проверяет историю исходников Registry. [Квитанция, контрольные суммы и результаты команд](../evidence/stale-sender-recovery.json)

### Сверка бюджета по финализированной цепочке

На остановленной установке запустите команду с теми же файлами конфигурации и доступом к восстановленной PostgreSQL. Ключ отправителя ей не нужен.

```bash
pnpm --silent --filter @blobbus/publisher exec node dist/cli.js audit-recovery-budget
```

Команда берёт хеш и высоту финализированного блока, проверяет их по канонической истории EL и читает все nonce плательщика от `initialNonce` до счётчика на этой высоте. За один вызов возвращается до 32 позиций. Размер страницы задаёт `BB_AUDIT_PAGE_SIZE` в диапазоне 1–128. Если `nextPageNonce` заполнен, передайте его как `BB_AUDIT_FROM_NONCE`, а также исходные `anchorNumber` и `anchorHash` как `BB_AUDIT_BLOCK_NUMBER` и `BB_AUDIT_BLOCK_HASH`. Собирайте страницы последовательно на одном неподвижном экземпляре БД. EL должен предоставить счётчик аккаунта на закреплённом блоке, тела нужных блоков и квитанции. Доступная история промежуточных состояний ускоряет поиск.

`pagePaidWei` складывает execution gas и blob gas всех квитанций страницы, в том числе при revert. Для `MATCHED` сверяются хеш подписанной попытки, исход и блок финализированной квитанции, списание ACTUAL, сумма резервов и их освобождение. `signedContextId` привязывает платёж к сохранённой попытке. `pageMatchedContextWei` учитывает только совпадения выбранного контекста. Расходы без локальной подписанной попытки попадают в `pageUnattributedWei`, даже при совпадении адреса Registry. Счётчики бюджета сверяются с журналом в одном снимке PostgreSQL.

При `UNKNOWN_TRANSACTION` сверьте квитанцию с независимым reader и сохранённым намерением отправителя. При `AWAITING_SETTLEMENT` проверьте обычное согласование сохранившейся попытки. `LEDGER_MISMATCH` указывает на расхождение в денежном учёте, `FINALIZED_HISTORY_CONFLICT` требует остановки и проверки канонической истории. Код выхода 6 сопровождает страницу с расхождениями или остановленным аккаунтом. Бюджетный отчёт доступен для чтения, а решение о возобновлении принимается по RB-09 после проверки всех страниц и остальных компонентов.

Для учения с финальной квитанцией запустите `BB_TEST_DR_FINALIZED=1 pnpm test:dr:electra`. Оно сопоставляет одну и ту же квитанцию в исходной БД и в восстановленной копии, снятой до отправки.

Для полного протокола выполните команду ниже в изолированном каталоге. Она проходит весь диапазон одного плательщика от `initialNonce` до финализированного счётчика на закреплённом блоке. Все страницы используют один снимок PostgreSQL. Вывод имеет формат JSON Lines.

```bash
pnpm --silent --filter @blobbus/publisher exec node dist/cli.js audit-recovery-budget-all > budget-audit.jsonl
```

Последняя запись `END` содержит число позиций и страниц, сумму комиссий в wei, нераспределённые расходы и SHA-256 всех предшествующих строк `PAGE` с их переводами строк. У прерванного прогона запись `END` отсутствует. Сохраните протокол в материалах инцидента. Для сверки двух установок запустите команду на каждой с одним `BB_AUDIT_BLOCK_HASH` и `BB_AUDIT_BLOCK_NUMBER`.

В учении с финальной квитанцией PostgreSQL восстановили из снимка возрастом 12 мин 7,863 с. Reader повторно нашёл blob в блоке 10. На финализированной высоте 64 аудит подтвердил 33 041 459 472 422 wei комиссии. В исходной БД этой сумме соответствовали подписанная попытка, квитанция и проводка. В восстановленной БД подписи отправителя не оказалось. Аудит отразил всю сумму как расход плательщика с неустановленной принадлежностью приложению. Sender сохранил остановку.

Для проверки повторной доставки использовали копию сохранившейся SQLite consumer, снятую после первого ACK. У восстановленного reader этого ACK не было. Consumer получил новый delivery ID, вернул прежний localCommitId и сохранил курсор 1. Следующий опрос вернул пустой список. Восстановление и сверка до этого состояния заняли 7,501 с. [Протокол учения](../evidence/finalized-stale-recovery.json) · [Исходные результаты и манифест развёртывания](../evidence/finalized-stale-recovery.tar.gz)
