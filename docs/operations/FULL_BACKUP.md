# Полный retained backup и проверяемое восстановление

Реализация: `packages/ops/src/full-backup.ts`, `full-archive.ts`; операторские команды recovery используют этот же формат. Bundle относится к одной локальной установке (`LOCAL_INSTALLATION`). Удалённая cloud workspace сохраняется отдельным `backup:cloud` со своей TLS/RLS проверкой и не объявляется включённой в local bundle.

## Состав и граница согласованности

Bundle содержит три локальные PostgreSQL schemas, SQLite producer и consumer, pinned application/configuration snapshot и все защищённые raw blobs publisher/reader. Неподтверждённые nonce families и orphaned/pending publications не отбрасываются из архива. Объекты дедуплицируются по versioned hash и проверяются по SHA-256, commitment и KZG proof.

На время SQL dump и двух SQLite online snapshots удерживается PostgreSQL SHARE barrier на всех таблицах publisher/reader/control. Реальные писатели ждут его освобождения. Архив копируется после снятия барьера через заранее импортированный repeatable-read snapshot. Снимок consumer сохраняет inbox, projection, cursor и ACK outbox; committed-but-unACKed событие остаётся безопасным кандидатом повторной доставки. Глобальная транзакция между PostgreSQL и SQLite не заявляется.

Полный cutoff — cutoff пары SQLite snapshots; PG cutoff не может быть позже. Проверка подписи inbox, replay projection, requested checkpoints и ACK/cursor соответствия выполняется дополнительно операторской командой recovery verify. Само совпадение файловых хешей не является подтверждением chain prefix.

## Создание

Требуются локальный доступ мигратора PostgreSQL, для TCP — loopback и отдельный `PGPASSFILE`, ключ backup (64 hex символа, owner `0600`), private каталог источника с `producer.sqlite`/`consumer.sqlite` и существующий output parent `0700`.

```sh
pnpm backup:full -- create \
  --config /private/profile.json \
  --source /private/installation/apps \
  --output /private/backups \
  --key-file /private/backup.key
```

Private keys, DSN и credentials из configuration snapshot не копируются; их ссылки и требования к восстановлению сохраняются явно. Содержимое SQL, SQLite и raw blobs шифруется AES-256-GCM; каждый ciphertext привязан к bundle/object identity. Итоговый `manifest.json` имеет SHA-256, который нужно сохранить отдельно от изменяемой копии bundle. Подмена manifest с произвольным новым хешем не является проверкой доверенного backup.

До snapshot проверяется свободное место: четырёхкратный размер локальных relations/SQLite, полный raw размер уникальных защищённых blobs и резерв 256 MiB. Даже почти пустой blob занимает 131 072 bytes. Ограничение текущего формата — 100 000 уникальных blobs; превышение останавливает создание. Потерянный объект, иной context/app, ошибка credentials, недостаток места или повреждённый proof не допускают публикации «полного» bundle.

## Проверка и isolated restore

```sh
pnpm backup:full -- verify \
  --bundle /private/backups/full-UUID --sha256 'доверенный-SHA256' \
  --key-file /private/backup.key

pnpm backup:full -- restore \
  --bundle /private/backups/full-UUID --sha256 'доверенный-SHA256' \
  --key-file /private/backup.key --output /private/recovered/installation
```

`--output` для restore — **точный новый путь**, не путь работающей установки. Родитель должен существовать и быть private. Существующий target не перезаписывается. Подготовка проходит в соседнем staging-каталоге и публикуется атомарно после полной проверки. PostgreSQL после restore остановлен, `pg_hba.conf` запрещает все подключения. Восстановленные source credentials не требуются для verification и не используются автоматически.

Native PostgreSQL restore сохраняет `postgres/reader-evidence.jsonl`: verified context/finality/checkpoint/ACK/cursor summary с потоковой digest footer. Это вход последующей содержательной проверки, а не команда возобновления sender. Самостоятельно запускать восстановленный publisher до reconciliation nonce families и chain identity нельзя; штатный порядок описан в RB-09 и операторских recovery-командах.

## Интеграция мониторинга и доказательства

`BB_RECOVERY_OBSERVATION_FILE` включает атомарный журнал проверенных операций. Только успешно созданный/проверенный полный retained bundle обновляет `full` observation. Старый cutoff не освежается по времени проверки. Частичные PG/SQLite/cloud backups сохраняют отдельные observations и не снимают требование полного RPO.

`pnpm test:backup:full` проверяет реальные PostgreSQL/SQLite snapshots, фактическое ожидание concurrent writer на SHARE barrier, отсутствие source credentials при restore, запрет перезаписи, повреждение ciphertext/manifest, неправильный ключ и KZG proof. Inventory разбирается и хешируется через один no-follow descriptor с bounded buffer; проверка не читает заново потенциально подменённый путь. Неуспешная проверка удаляет только собственный staging output.

Необходимы отдельные измеренные DR/RTO и reference-host записи для release gate. Успех этих локальных интеграционных проверок не выдаётся за запуск на второй машине, новом Docker volume или реальной Ethereum-сети.
