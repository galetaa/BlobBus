# Наблюдаемость основного выпуска

Реализация: `packages/observability`. Метрики читают реальные наблюдения процессов и хранилищ. Отсутствие наблюдения не подменяется нулевым отставанием, свежей ценой или успешной резервной копией. Экспорт не изменяет состояние протокола, не отправляет транзакции и не выполняет повторные RPC-запросы.

## Включение

Создайте отдельный файл ключа для мониторинга с правами `0600` в каталоге владельца с правами `0700`. Допустимы 32–128 символов base64url. Ключ API, cookie пользовательского сеанса и ключ подписи не подходят в качестве общего ключа мониторинга.

```sh
umask 077
mkdir -p /private/blobbus-monitoring
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))" > /private/blobbus-monitoring/metrics.key
export BB_METRICS_TOKEN_FILE=/private/blobbus-monitoring/metrics.key
export BB_RECOVERY_OBSERVATION_FILE=/private/blobbus-monitoring/recovery.json
export BB_PUBLISHER_METRICS_PORT=9301
export BB_READER_METRICS_PORT=9302
export BB_PRODUCER_METRICS_PORT=9303
export BB_CONSUMER_METRICS_PORT=9304
make start PROFILE=local-demo CONFIG=/private/profile.json
```

`make start` передаёт только разрешённые параметры и устанавливает `BB_METRICS_ENVIRONMENT` равным профилю. Порты разных workers не должны совпадать друг с другом или с портом gateway. Worker без соответствующего профилю процесса не запускается ради мониторинга. Для отдельного CLI процесса задаются `BB_METRICS_ENVIRONMENT`, `BB_METRICS_TOKEN_FILE` и один `BB_WORKER_METRICS_PORT` напрямую. `BB_STRUCTURED_LOGS=0` отключает структурированный диагностический поток; обязательный аудит в БД продолжает работать.

HTTP API экспортируют `GET /metrics` на собственном адресе API. Адрес публичного интерфейса Next.js не следует автоматически считать адресом metrics. Workers слушают только `127.0.0.1`. Пример локальной конфигурации Prometheus находится в `infra/monitoring/prometheus.example.yml`; пути к credential file и реальные targets нужно указать для своей установки. Для внешнего мониторинга используется штатный защищённый канал к этой машине.

Без файла ключа HTTP маршрут вообще отсутствует. Проверяется только заголовок `Authorization: Bearer …`; cookie, query string, forwarded headers и обычная роль пользователя не дают доступа. Символические ссылки и доступные группе/остальным ключи отвергаются. Ошибка сбора возвращает HTTP `503`, сохраняет ранее наблюдённые факты и устанавливает `collection_success=0`.

## Семантика данных

| Группа | Источник и смысл |
|---|---|
| Admission | Время до завершения HTTP ответа; `202` — durable accepted, `200` — duplicate, ошибки разделены конечными кодами |
| Queue | Только текущий publisher context; реальные строки и объём outstanding событий, возраст по классу обслуживания |
| Scheduler | Полный dispatch tick; `scanned_rows` берётся из реальных SQL-счётчиков heap/index, candidates — из фактического плана; без включённого экспортера дополнительный диагностический SQL не выполняется |
| Attempts | Durable send observations и актуальный UNKNOWN; повторная отправка учитывается, неподтверждённый результат не считается dispatch |
| Dispatch | Первая успешная RPC acceptance каждого logical event минус сохранённый `acceptedAt`; повторный scrape не добавляет событие второй раз |
| Deadline | `deadline_miss_total / dispatch_eligible_total`; знаменатель — события с наблюдённым первым успешным dispatch. Это не доля всего предложенного потока и не end-to-end финальность |
| Reader | Scan lag только при наблюдённом head; finality lag по timestamp head/finalized; действительные GAP/CONFLICT/DLQ и retrieval attempts |
| Recovery | Только проверенный полный retained backup даёт full RPO. Проверка отдельного PostgreSQL, SQLite или cloud компонента не закрывает полноту backup |
| Saturation | CPU относительно доступного процессу параллелизма, DB pool; это диагностические показатели, а не доказательство reference-host NFR |
| Cloud | Завершённые ответы BFF по фиксированному классу операции, ошибки, конфликты, задержка получения SQL connection и подтверждённые COMMIT |
| JobDraft | Текущее число строк SQLite для настроенного app, отдельно `DRAFT` и `PUBLISHED`; завершённые неуспешные HTTP-команды CRUD/publish |

Duration buckets, секунды: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, +Inf`.
Dispatch-delay buckets: `0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, +Inf`.

У процесса есть жёсткий бюджет 512 реально экспортируемых series; histogram учитывается вместе с buckets, count и sum. Значения labels выбираются из закрытых перечислений. Event ID, tx hash, account, URL, request ID, exception и payload в labels не попадают. Финансовые значения берутся из integer wei в хранилищах и экспортах, а не из monitoring float.

## Метрики совместных данных и черновиков

Эти наблюдения закрывают прикладную часть §24.7 и REQ-CLOUD-017. Имена в таблице приведены с префиксом экспортера. Все счётчики относятся к текущему процессу и обнуляются после его перезапуска; durable audit и operation receipts остаются самостоятельными источниками истории.

| Метрика | Единицы и точное значение |
|---|---|
| `blobbus_cloud_requests_total` | Число завершённых HTTP-ответов cloud BFF; labels `operation`, `state=2xx/3xx/4xx/5xx`. Повтор той же команды учитывается как новый HTTP-запрос |
| `blobbus_cloud_request_duration_seconds` | Histogram времени от получения запроса до завершения ответа, включая проверку прав и ожидание SQL; label `operation` |
| `blobbus_cloud_errors_total` | Завершённые ответы `4xx/5xx`, включая отказы авторизации и недоступность; labels `operation`, `state` |
| `blobbus_cloud_conflicts_total` | Ответы `409`: revision, idempotency или quota conflicts; label `operation` |
| `blobbus_cloud_provisioning_failures_total` | Ошибки вызова membership provisioning после проверки авторизации, лимита и DTO; label `state=4xx/5xx`. Ошибка самой телеметрии не меняет исходный HTTP outcome |
| `blobbus_cloud_pool_acquire_duration_seconds` | Histogram ожидания `pool.connect()`, включая создание соединения; наблюдаются и успех, и отказ; label `pool_role=runtime/provision` |
| `blobbus_cloud_pool_acquire_failures_total` | Неуспешное получение connection. Ошибка SQL после получения connection сюда не входит |
| `blobbus_cloud_pool_waiting` | Число ожидающих клиентов на последней наблюдавшейся границе transaction. Это срез, а не непрерывно обновляемый gauge и не максимум очереди |
| `blobbus_cloud_last_successful_commit_timestamp_seconds` | Unix timestamp последнего COMMIT, подтверждённого PostgreSQL этому процессу. Включает read-only transactions; отсутствует до первого наблюдения. UNKNOWN, rollback и outage не обновляют timestamp |
| `blobbus_job_drafts` | Число committed строк `job_drafts` настроенного приложения, независимо от owner; label `state=DRAFT/PUBLISHED`. `PUBLISHED` не означает Ethereum FINALIZED |
| `blobbus_job_draft_command_failures_total` | Завершённые неуспешные HTTP-команды producer; `operation=create/update/delete/publish`, `reason_code` из закрытого словаря. Повторный отказ увеличивает счётчик, но не означает новое бизнес-событие |

Классы cloud операций: `health`, `workspaces`, `profile_read`, `profile_write`, `views_read`, `views_write`, `notes_read`, `notes_write`, `membership_write`, `operation_read`. В label передаётся класс маршрута, никогда фактический URL или идентификатор ресурса. Показатель последнего COMMIT подтверждает доступность transaction path, но сам по себе не доказывает сохранение конкретной формы: для этого проверяются её receipt и авторизованный GET.

`JobDraft` inventory собирается только из завершённого состояния SQLite. Если сбор попал внутрь незаконченной transaction, scrape возвращает ошибку, а прежний sample сохраняется. Экспорт не выполняет бизнес-команд и не копирует title, payload или персональные поля. SQL observer вызывается синхронно и ограниченно; исключение наблюдателя подавляется и не превращает уже подтверждённый COMMIT в retry.

Для приёмки мониторинга проверяют успех, `409`, недоступность cloud, отказ provisioning, повтор команды и перезапуск процесса. Отдельно проверяют `401` без monitoring credential, отсутствие секретов/IDs в labels и неизменность last-successful-commit во время реального outage. Компонентные проверки находятся в `packages/db/test/transaction-observer.test.mjs`, `packages/observability/test/telemetry.test.mjs`, `apps/demo-producer/test/draft-metrics.test.mjs` и `apps/dashboard/test/cloud-workspace.mjs`; они не заменяют измерение конкретной установки.

## Трассировка и редактирование логов

HTTP server, исходящие SDK HTTP вызовы, admission, production tick, raw transaction submission, scan/retrieval, producer dispatch и consumer commit/ACK имеют измеренные spans. Контекст передаётся по W3C `traceparent`; неверный, all-zero или чрезмерный входной контекст заменяется новым. AsyncLocalStorage разделяет одновременно обслуживаемые запросы. Для очередей связь между отдельными spans осуществляется по неизменному `event_id`/`tx_hash`; бесконечный HTTP span через перезапуск процесса не создаётся.

В JSON-логи попадают только allowlisted идентификаторы, время, длительность, статус и конечные коды. Тела запросов, payload, cookie, DSN, private keys, API keys, URL, содержимое исключений и их stack не сериализуются. Транспорт и retry policy SDK не изменены трассировкой. Ошибка трассируемой операции возвращается вызывающему без автоматического повторения.

## Сигналы и действия

`infra/monitoring/alerts.rules.yml` соответствует `AlertEngine` и ссылается на существующие процедуры `docs/15_RUNBOOKS.md`.

| Сигнал | Условие | Действие |
|---|---|---|
| FINALITY_CONFLICT | Подтверждённый конфликт finalized anchor | RB-04; сохранить HALT и доказательства |
| LANE_CONFLICT | Подлинный конфликт lane | RB-07; не выбирать победителя по очередности |
| UNKNOWN_NONCE | Неопределённость более 120 секунд | RB-01; reconcile той же nonce family |
| FEE_STALE | Quote старше двух наблюдённых heads | RB-03; не принимать решение по старой цене |
| SCAN_STALLED | Scan не продвинулся при трёх новых heads | RB-03; тихая сеть сама по себе не является зависанием |
| ARCHIVE_CORRUPT / UNAVAILABLE | Не прошла проверка либо отсутствует нужный объект | RB-05; независимая повторная проверка |
| GAP | Зафиксирован разрыв | RB-06; восстановить предшественника, не пропускать позицию |
| BACKUP_OVERDUE / UNVERIFIED / FAILED | Full backup старше 24 часов, отсутствует проверенный cutoff или повреждён recovery journal | RB-09; создать и проверить полный bundle |

Recovery journal записывается атомарно, под private lock, только после успешной проверки. Повторная проверка старого backup сохраняет старый cutoff. Неуспешная частичная проверка не снимает критические сигналы. Если процесс аварийно завершился с lock-файлом, перед его удалением нужно проверить отсутствие живой операции; автоматического обхода блокировки нет.
