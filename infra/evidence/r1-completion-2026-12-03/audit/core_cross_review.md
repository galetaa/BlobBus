# Независимое review cloud/UI instrumentation

Проверены текущие изменения другого исполнителя: `packages/db/src/transaction.ts`, `packages/db/src/cloud.ts`, `packages/observability/src/metrics.ts`, `apps/dashboard/src/cloud-telemetry.ts`, `apps/dashboard/src/server.ts`, `apps/dashboard/web/ui/api.ts`, `apps/dashboard/web/ui/policy-editor.tsx`; смежные tests и lifecycle родительских React components.

Review выполнено 3 декабря 2026 года после успешных core suites. Чужие файлы не менялись. Полные suites не повторялись. Для трёх найденных конкретных рисков выполнены короткие самостоятельные reproduction программы на собранном текущем коде, Node 22.21.1.

## Найденные дефекты

### REVIEW-01. Ошибка метрики может заменить исходный provisioning failure

**Файлы:** `cloud-telemetry.ts:provisioningFailed`, error path `server.ts` после `members.add`.

`provisioningFailed` напрямую вызывает `registry.increment`. Server вызывает его внутри `catch` перед `throw error`. Ошибка registry выходит из этого catch и заменяет исходный AuthError либо другую причину отказа. Это расходится с требованием, чтобы telemetry не меняла результат операции и семантику неизвестного исхода.

Воспроизведение: `new MetricsRegistry('dashboard', 'ci', 1)` является допустимой конфигурацией; стартовый sample исчерпывает series budget. После `instrumentCloudMetrics` исходный `AuthError(403, 'SCOPE_DENIED')` пропущен через настоящий helper и ту же форму catch. Получен `METRIC_SERIES_BUDGET` вместо исходного объекта.

Фактический вывод reproduction:

```json
{"result":"REPRODUCED","original":"SCOPE_DENIED","escaped":"METRIC_SERIES_BUDGET"}
```

**Предлагаемое исправление:** best-effort обработка внутри `provisioningFailed` либо защищённая запись в error path; исходный exception должен оставаться тем же объектом. Regression: метрика, намеренно бросающая исключение или исчерпавшая budget, не меняет 403/409/503 и `COMMIT_OUTCOME_UNKNOWN` исходной операции. SQL transaction observer уже имеет нужную изоляцию; менять его commit semantics не требуется.

### REVIEW-02. HEAD чтение учитывается как запись

**Файл:** `cloud-telemetry.ts:operation`.

Ветви profile/views/notes считают чтением только `method === 'GET'`; остальные методы отнесены к write. Fastify автоматически предоставляет HEAD для GET. Настоящий `Fastify.inject({ method: 'HEAD', url: '/bff/v1/workspaces/fixture/profile' })` вернул 200 и увеличил `operation="profile_write"`.

**Предлагаемое исправление:** HEAD на зарегистрированном read route учитывать как read либо явно исключить из operation telemetry; не приписывать ему запись. Regression: GET и HEAD profile/views/notes имеют одинаковый read class; PATCH/POST/DELETE по-прежнему write. Ошибка влияет на достоверность метрик, а не изменяет данные.

### REVIEW-03. Detach может восстановить уже закрытый observer

**Файл:** `packages/db/src/cloud.ts:observeCloudTransactions`.

Замыкание сохраняет previous observer и восстанавливает его при detach текущего. При порядке `register A → register B → detach A → detach B` первый detach ничего не делает, второй возвращает A, хотя владелец A уже закрыт. Следующая cloud transaction снова вызывает A.

Воспроизведение использовало fake Pool с `connect` отклонённым как OFFLINE: после обоих detach следующая `cloudTransaction` вызвала `acquired` у закрытого A. Изменять реальные БД или credentials не требовалось.

Фактический вывод reproduction для REVIEW-02/03:

```json
{"result":"REPRODUCED","headClass":"profile_write","observersAfterBothDetached":["closed-A"]}
```

**Предлагаемое исправление:** хранить активные registrations с отдельными token и выбирать последнюю ещё активную, либо явно запретить несколько владельцев. Detach должен быть идемпотентен, корректен в любом порядке и не возвращать закрытый registration. При единственном server/pool дефект не проявляется; его область влияния ограничена overlapping lifecycle и метриками.

## Проверки, не выявившие нового дефекта

- `inTransaction` уведомляет `acquired` отдельно от SQL, защищает синхронные exceptions observer и вызывает `committed` только после успешного ответа на COMMIT. Work failure сохраняет rollback; потеря COMMIT response остаётся `COMMIT_OUTCOME_UNKNOWN` и discard connection. Metrics callbacks не получают SQL connection, исходный result не преобразуется.
- Словарь новых labels замкнут. Operation определяется шаблоном серверного route, а не пользовательским URL/ID. Metric data не содержит actor/workspace/job/event IDs, user content, DSN или tokens. Внутренние SQL error messages не добавлены в metric labels.
- Нормализация IPv6 убирает URL brackets только из host, передаваемого socket и certificate identity check. `rejectUnauthorized: true`, доверенная CA и проверка SAN остаются; DNS продолжает использовать SNI.
- `useWrite` сохраняет прежний key и подпись path/method/body/headers для всех HTTP 5xx. Fetch/JSON/timeout и invalid success response уже преобразуются в ApiError 503. Чужое изменённое тело не отправляется вместо незавершённой команды. Это сохранение действует в рамках существующего mounted form; изменение не заявляет durable browser storage для всех cloud commands.
- Policy storage recovery не удаляет повреждённый или недоступный command автоматически. До успешного чтения новая mutation закрыта. Reset требует явного действия и сравнивает текущие bytes с наблюдённой damaged записью. Более новая запись не удаляется. Access-denied read не создаёт кнопку, позволяющую слепой reset.
- Родитель `Workspace` имеет key `userId + authRevision`, поэтому смена локальной session identity пересоздаёт дерево с отдельным lifecycle; обычная смена session не переиспользует in-flight PolicyEditor с новым пользователем.

## Границы review

Observer API документирует синхронные bounded callbacks. В этом review подтверждена именно используемая реализация с синхронными callbacks; гарантия для произвольных async/зависших сторонних observers не заявляется. Новые live PostgreSQL/TLS/Chromium results ведёт исполнитель dashboard. Завершение review не является повторной приёмкой всего UI/cloud.

Статус трёх замечаний на момент записи: переданы root и владельцу файлов, исправления ожидаются. После изменения достаточно целевых regressions и интеграционного build; ранее пройденные широкие suites не требуется повторять без нового риска.
