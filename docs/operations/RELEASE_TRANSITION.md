# Обновление, отказ от несовместимого rollback и forward repair

Обновление сохраняет подписанную историю, nonce families, reservations и receipts операторских команд. Смена версии binary не даёт права удалять tx attempts, сбрасывать nonce либо переписывать migration ledger. Перед изменением работающего deployment применяются pause, complete verified backup и проверка совместимости целевой версии. При необратимой additive migration старый runtime должен отказаться от запуска; штатный выход — совместимый forward repair или отдельно согласованное восстановление в новую остановленную установку с reconciliation.

## 1. Последовательность для оператора

1. Проверить digest выбранного release, configuration/application/deployment pins, schema ledger и действительное решение о приёмке. `release:verify --integrity-only` удостоверяет целостность конкретного архива; оно само по себе не является разрешением на production promotion.
2. Через `pnpm ops -- runtime pause --target both --dry-run --reason '…'` получить текущую revision, затем выполнить тот же intent с `--apply --expected-revision`. Сохранить durable operation ID. Проверить, что intake и dispatch действительно paused. Наличие UNKNOWN не разрешает заново создавать family или nonce.
3. Выполнить полный backup по [FULL_BACKUP.md](FULL_BACKUP.md), проверить его и восстановить отдельный stopped/deny-all target. Сохранить independent bundle SHA, полный состав, cutoff и migration requirements. До проверки восстановления успешным backup считается только полностью verified bundle.
4. Остановить старые процессы штатным SIGTERM; убедиться, что их launcher завершился и не осталось второго активного writer. Применить только объявленные additive migrations новой версии и сверить старый ledger prefix побайтно.
5. Запустить новую версию с прежними identity, runtime credentials и persisted state. Проверить `/health/ready`, scoped status и защищённый `/metrics`. Если старый binary несовместим с новым ledger, его startup должен завершиться до готовности с `MIGRATION_INCOMPATIBLE`; попытка целевой миграции назад возвращает `MIGRATION_DOWNGRADE_UNSUPPORTED`.
6. При отказе rollback оставить данные на новой схеме и использовать совместимый исправленный runtime. Сохранить signed bytes/hashes, account nonce и все budget ledger строки. Для UNKNOWN/SUBMITTED выполнить inspect → reconcile по [OPERATOR_CLI.md](OPERATOR_CLI.md); Canonical EL/CL observations определяют дальнейший результат. Не скрывать неразрешённый outcome удалением attempt.
7. После reconciliation подготовить `runtime resume --target both --dry-run`, применить с exact expected revision и дождаться конечной receipt. Worker повторно проверяет deployment, nonce/finality и account fencing прежде, чем снять pause. Проверить новое наблюдаемое состояние, отсутствие повторного расхода/новой nonce и разрешение конкретных alerts.

## 2. Воспроизводимая native rehearsal

После сборки workspace выполните на новом disposable PostgreSQL fixture:

```sh
BB_TEST_PG_TRANSPORT=tcp \
BB_RELEASE_TRANSITION_EVIDENCE=/new/private/native-release-transition.json \
bash packages/db/test/postgres.sh ../ops/test/release-transition.integration.mjs
```

Для обычного private Unix fixture опустите `BB_TEST_PG_TRANSPORT=tcp`. Файл evidence не должен существовать. Тест не читает базу рабочего deployment и не использует его signer.

Exercise извлекает publisher/database/workspace modules из сохранённого release `78ee25a`. SHA-256 архива, manifest и каждого извлечённого файла проверяются до исполнения. Внешние библиотеки используются из текущего исправленного dependency tree; исходные объявления и фактические версии записываются в результат. Это проверка совместимости сохранённого модуля и данных, а не новая квалификация полной старой поставки.

Проверяются реальные old/new publisher HTTP и one-tick dispatch процессы, реальные CLI/BFF/current sessions, настоящие PostgreSQL/SCRAM, durable sign/broadcast/nonce/budget paths и шифрованный dump с отдельным восстановлением. Старый runtime создаёт calldata attempt; loopback HTTP peer получает signed bytes и разрывает соединение. В disposable observation явно задаётся возраст 130 секунд для проверки порога UNKNOWN_NONCE; это не измерение прошедших 130 секунд.

После pause и backup тест выполняет upgrade из publisher20/reader22/control22, сверяет неизменность старого ledger и истории, проверяет отказ старого binary на новой схеме и запрет downgrade. Новый process публикует alert на настоящем защищённом `/metrics`. Оператор через CLI создаёт reconcile intent, обычный worker обрабатывает canonical receipt, затем guarded resume завершает durable command. Тест сверяет неизменные signed bytes, event/transaction/family IDs, nonce, прежние budget entries, идемпотентность команд, единственный send и переход alert в resolved.

Ethereum RPC здесь является явно заданным loopback fixture. Live EL/CL cutover, deployment на Docker, отказ всех зависимостей, весь alert-routing campaign, reference-host RPO/RTO и независимая подписанная G8 приёмка требуют отдельных наблюдений. Полный локальный прогон и его точные source hashes сохраняются через `scripts/test/ops-qualification.py`; старые результаты не заменяются новыми датами.
