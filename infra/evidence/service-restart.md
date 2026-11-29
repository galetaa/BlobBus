# Восстановление сервисов после SIGKILL

На commit `0374213` четыре процесса продолжили обработку в пределах 60 секунд при сохранённых PostgreSQL и SQLite. Для T-NFR-003/BB-058 измерялись готовность и наблюдаемый следующий результат. В наборе `pnpm test:fault` прошли 36 проверок. [Точные времена, конфигурация и идентификаторы](service-restart.json)

| Процесс | До готовности | До подтверждения результата | Что сверено после перезапуска |
|---|---:|---:|---|
| Publisher HTTP | 445 мс | 493 мс | Повтор идентичного подписанного запроса вернул исходный eventId, acceptedAt и deadlineAt из committed admission. |
| Publisher sender | 15,513 с | 15,565 с | После истечения исходной 15-секундной lease новый процесс получил fencing token, сопоставил состояние SUBMITTING с исходным hash и перевёл попытку в SUBMITTED. После финализации учтено 63 000 wei тестового расхода, остаток резерва равен нулю. Зарегистрирована одна отправка исходных bytes. |
| Reader | 1,621 с | 1,623 с | После остановки посреди запроса логов сохранился курсор блока 2 и финализированный блок 1. Reader сохранил прежний блок 2 как orphaned, прочитал замену и блок 3, проверил calldata и подпись, довёл подтверждённый префикс lane до события 2. |
| Consumer | 349 мс | 350 мс | Процесс остановлен после remote ACK commit до получения ответа. Новый worker повторил ACK с прежним localCommitId и получил ALREADY_ACKNOWLEDGED. В SQLite осталась одна job в состоянии STARTED, локальный и удалённый курсоры достигли 2. |

Для sender, reader и consumer отсчёт начат перед отправкой SIGKILL. Для HTTP-приёма отсчёт начат после получения уведомления о завершении убитого процесса. Сигналом готовности HTTP служил успешный запрос `/health/ready`, для worker использовался IPC-сигнал штатного supervisor. Результаты проверены отдельными соединениями к БД. Сеть sender и reader воспроизводила заданные EL/CL-ответы через loopback. Для consumer использовался штатный reader HTTP API с проверкой полномочий. Временные базы располагались в tmpfs. Эти измерения относятся к остановке отдельных процессов при исправном хранилище.

Для воспроизведения из корня репозитория выполните команду с новым каталогом. В нём появятся четыре JSON с текущими результатами.

```sh
result_dir=$(mktemp -d)
BB_INTAKE_RESTART_EVIDENCE="$result_dir/intake.json" \
BB_SENDER_RESTART_EVIDENCE="$result_dir/sender.json" \
BB_READER_RESTART_EVIDENCE="$result_dir/reader.json" \
BB_CONSUMER_RESTART_EVIDENCE="$result_dir/consumer.json" \
pnpm test:fault
```

## Отказы хранилища T-REL-016

В тесте publisher запрос к подписанному событию прошёл авторизацию, когда сокет PostgreSQL хранилища admission был недоступен. Fastify вернул 503 с retryable=true. В БД было ноль квитанций. При доступном сокете тот же запрос получил 202, следующий повтор — 200 с исходными acceptedAt и deadlineAt. В БД осталась одна квитанция. [Интеграционная проверка publisher](../../apps/publisher/test/admission.test.mjs)

В файловой SQLite ограничение max_page_count вызвало SQLITE_FULL при записи намерения ACK после изменения бизнес-строки и курсора. Consumer ответил LOCAL_STORAGE_ERROR. После повторного открытия четыре таблицы совпали с состоянием до ошибки. При снятом ограничении событие применилось один раз, повтор вернул тот же localCommitId. [Тест исчерпания страниц](../../apps/demo-consumer/test/consumer.test.mjs)

Отдельный тест запустил дочерний consumer под Linux со strace 6.13. Первая синхронизация временного файла SQLite WAL получила EIO. Consumer не отправил ACK, а после открытия базы в inbox, jobs, local_cursors и ack_outbox оказалось по ноль строк. Повтор записал одно изменение и отправил ACK. Ещё одна доставка подтвердила прежний localCommitId. SQLite 3.50.4 работала в WAL с synchronous=FULL. Для повтора после сборки demo-consumer выполните `node apps/demo-consumer/test/wal-sync-fault.mjs` в корне репозитория. Сценарий также входит в `pnpm test:fault`. [Результат с версией и исходами](consumer-wal-sync.json) · [Сценарий](../../apps/demo-consumer/test/wal-sync-fault.mjs)
